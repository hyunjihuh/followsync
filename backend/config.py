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
CHECK_MODEL = os.getenv("CHECK_MODEL", "gpt-5.4-mini")

# Speed knobs for Check (see docs/notes.md, "latency")
CHECK_IMAGE_DETAIL = os.getenv("CHECK_IMAGE_DETAIL", "low")        # low | high | auto
CHECK_REASONING_EFFORT = os.getenv("CHECK_REASONING_EFFORT", "")    # e.g. minimal, low; empty = model default

# Mock mode: run the whole app without an API key or a working pipeline
MOCK = os.getenv("MOCK", "").lower() in ("1", "true", "yes") or not OPENAI_API_KEY

TUTORIAL_DIR.mkdir(parents=True, exist_ok=True)
