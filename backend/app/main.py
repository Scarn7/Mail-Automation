import os
from contextlib import asynccontextmanager
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

load_dotenv(Path(__file__).resolve().parent.parent / ".env")

from app.routers.documents import router as documents_router
from app.routers.email import router as email_router
from app.routers.upload import router as upload_router
from app.services.email_sender import close_smtp_connection


@asynccontextmanager
async def lifespan(_app: FastAPI):
    yield
    close_smtp_connection()


# SECURITY: This app has NO login/authentication and uses single-process
# in-memory duplicate-send protection. Always bind uvicorn to 127.0.0.1
# with a single worker and do NOT expose it publicly.
app = FastAPI(title="Faculty Mail Automation", lifespan=lifespan)

allowed_origins = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
]
frontend_url = os.getenv("FRONTEND_URL", "").strip().rstrip("/")
if frontend_url and frontend_url not in allowed_origins and frontend_url != "*":
    allowed_origins.append(frontend_url)

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=False,
    allow_methods=["POST", "GET", "OPTIONS"],
    allow_headers=["*"],
)

app.include_router(upload_router, prefix="/api")
app.include_router(email_router, prefix="/api")
app.include_router(documents_router, prefix="/api")
