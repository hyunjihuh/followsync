import os
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")

DATA_DIR = ROOT / "data"
TUTORIAL_DIR = DATA_DIR / "tutorials"   # cache, git-ignored
SAMPLE_DIR = DATA_DIR / "samples"       # committed mock data
FRONTEND_DIR = ROOT / "frontend"

OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "")

# Models
ANALYZE_MODEL = os.getenv("ANALYZE_MODEL", "gpt-5.4-mini")
TRANSCRIBE_MODEL = os.getenv("TRANSCRIBE_MODEL", "whisper-1")
GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "")
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "")
# Pass 1 engine: "openai" (sampled frames) or "gemini" (whole video)
ANALYZE_ENGINE = os.getenv("ANALYZE_ENGINE", "openai")
CHECK_MODEL = "gpt-6.1-terra"
CHECK_SERVICE_TIER = "fast"
CHECK_REASONING_EFFORT = "none"

CHECK_IMAGE_DETAIL = os.getenv("CHECK_IMAGE_DETAIL", "low")

# Mock mode: run the whole app without an API key or a working pipeline
MOCK = os.getenv("MOCK", "").lower() in ("1", "true", "yes") or not OPENAI_API_KEY

TUTORIAL_DIR.mkdir(parents=True, exist_ok=True)
