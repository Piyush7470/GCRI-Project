import "dotenv/config";
import "./bootstrap/sanitizeEnv.js";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import mongoose from "mongoose";
import { connectDB } from "./config/db.js";
import { ensureCloudinaryConfigured } from "./config/cloudinary.js";
import { isS3Required, s3Service } from "./services/s3.service.js";
import v1Routes from "./routes/index.js";
import { errorHandler } from "./middlewares/errorHandler.js";
import { apiLimiter } from "./middlewares/rateLimiter.js";
import { emailService } from "./services/email.service.js";

// Legacy Cloudinary env is still sanitized so a bad CLOUDINARY_URL cannot crash boot.
// New logo and avatar uploads use S3. Existing Cloudinary URLs keep working until migrated.
ensureCloudinaryConfigured();
if (isS3Required()) {
  void s3Service.checkBucket().then((status) => {
    if (!status.ok) {
      console.error(
        `[S3Service] STORAGE_DRIVER=s3 but bucket "${status.bucket || "(unset)"}" is not reachable. Uploads will fail closed. ${status.error || ""}`.trim()
      );
    }
  });
}

if (!emailService.isReady()) {
  console.warn(
    "[email] SMTP not ready — set SMTP_HOST, SMTP_USER, SMTP_PASS (and SMTP_FROM or EMAIL_FROM) in .env"
  );
}

const app = express();
const PORT = process.env.PORT || 5000;

import swaggerUi from "swagger-ui-express";
import { swaggerSpec } from "./config/swagger.js";

// Security and utility middlewares
app.use(
  helmet({
    contentSecurityPolicy: false, // Allows Swagger UI to render CDN stylesheets/scripts
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
  })
);
if (process.env.NODE_ENV === "production") {
  // Nginx terminates TLS. One hop keeps rate limits and client IPs correct.
  app.set("trust proxy", 1);
}

const defaultCorsOrigins = [
  "http://localhost:3000",
  "http://localhost:3001",
  "https://gcrai-fe.vercel.app",
  "https://gcri-project.vercel.app",
  "https://graiceaudit.ai",
  "https://www.graiceaudit.ai",
];
const envCorsOrigins = [
  process.env.CORS_ORIGIN,
  process.env.FRONTEND_URL,
  process.env.CLIENT_BASE_URL,
  process.env.APP_URL,
]
  .filter((value): value is string => Boolean(value && value.trim()))
  .flatMap((value) => value.split(","))
  .map((origin) => origin.trim())
  .filter(Boolean);
const corsOrigins = [...new Set([...defaultCorsOrigins, ...envCorsOrigins])];

app.use(
  cors({
    origin: corsOrigins.length === 1 ? corsOrigins[0] : corsOrigins,
    credentials: true,
  })
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(morgan(process.env.NODE_ENV === "production" ? "combined" : "dev"));

// Swagger Documentation UI
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.use("/api/v1/docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.get("/api-docs.json", (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.send(swaggerSpec);
});

// Static uploads serving for local fallback
import("./services/s3.service.js").then(({ s3Service }) => {
  app.use("/uploads", express.static(s3Service.getUploadsDir()));
});

// API Routes
app.use("/api/v1", apiLimiter, v1Routes);

app.use((req, res) => {
  if (req.originalUrl.startsWith("/api/")) {
    return res.status(404).json({
      success: false,
      error: {
        message: `Route not found: ${req.method} ${req.originalUrl}`,
        code: "ROUTE_NOT_FOUND",
        hint: "Restart the API after git pull and run npm run build in backend/. Analytics: GET /api/v1/dashboard/admin/analytics",
      },
    });
  }
  res.status(404).send(`Cannot ${req.method} ${req.originalUrl}`);
});

// Global Error Handler
app.use(errorHandler);

// Start server after connecting to database
async function startServer() {
  try {
    if (process.env.MONGODB_URI) {
      await connectDB();
    } else {
      console.warn("[Server] MONGODB_URI not provided. Running without active database connection.");
    }

    const server = app.listen(PORT, () => {
      console.log(`[Server] GRAICE Backend API listening on port ${PORT}`);
      console.log(`[Server] Health Check available at: http://localhost:${PORT}/api/v1/health`);

      import("./services/scheduler.service.js")
        .then(({ platformScheduler }) => {
          platformScheduler.startScheduler();
        })
        .catch((err) => {
          console.error("[Server] Failed to initialize platform scheduler:", err);
        });
    });

    const shutdown = (signal: string) => {
      console.log(`[Server] ${signal} received. Closing HTTP server and database.`);
      server.close(() => {
        void import("./services/scheduler.service.js")
          .then(({ platformScheduler }) => platformScheduler.stopScheduler())
          .catch(() => undefined)
          .finally(() => {
            void mongoose.connection.close(false).finally(() => process.exit(0));
          });
      });
      setTimeout(() => process.exit(1), 10_000).unref();
    };
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.once("SIGINT", () => shutdown("SIGINT"));
  } catch (error) {
    console.error("[Server] Fatal error starting server:", error);
    process.exit(1);
  }
}

startServer();

export default app;
