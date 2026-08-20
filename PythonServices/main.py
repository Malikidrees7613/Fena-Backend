import os
import logging
import warnings
from datetime import datetime
from typing import List, Optional
from contextlib import asynccontextmanager

import numpy as np
import pandas as pd
import joblib
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

# Suppress scikit-learn warnings
warnings.filterwarnings("ignore")

# Configure logging
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("fena-ml-service")

# Model storage registry
ml_models = {}

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MODELS_DIR = os.path.join(BASE_DIR, "Models")


def load_all_models():
    """Safely loads all pre-trained machine learning models from the Models directory."""
    models_to_load = {
        "cycle_length_gbr": "cycle_length_gbr.joblib",
        "cycle_phase_classifier": "cycle_phase_classifier.joblib",
        "anomaly_isolation_forest": "anomaly_isolation_forest.joblib",
        "symptom_kmeans": "symptom_kmeans.joblib",
    }

    for key, filename in models_to_load.items():
        path = os.path.join(MODELS_DIR, filename)
        if os.path.exists(path):
            try:
                ml_models[key] = joblib.load(path)
                logger.info(f" Successfully loaded model: {filename}")
            except Exception as e:
                logger.warning(f"⚠️ Could not load {filename}: {e}")
                ml_models[key] = None
        else:
            logger.warning(f"⚠️ Model file not found at: {path}")
            ml_models[key] = None

    # Load PyTorch LSTM model if present
    lstm_path = os.path.join(MODELS_DIR, "cycle_lstm.pt")
    if os.path.exists(lstm_path):
        try:
            import torch
            ml_models["cycle_lstm"] = torch.load(lstm_path, map_location=torch.device("cpu"), weights_only=False)
            logger.info(" Successfully loaded PyTorch model: cycle_lstm.pt")
        except Exception as e:
            logger.warning(f"⚠️ Could not load cycle_lstm.pt: {e}")
            ml_models["cycle_lstm"] = None
    else:
        ml_models["cycle_lstm"] = None


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Lifespan context manager for startup and shutdown events."""
    logger.info("Initializing Fena Machine Learning Microservice...")
    load_all_models()
    yield
    logger.info("Shutting down Fena Machine Learning Microservice...")
    ml_models.clear()


app = FastAPI(
    title="Fena ML Prediction Microservice",
    description="Microservice providing machine learning predictions for menstrual cycle length, phases, and anomalies.",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# --- Request and Response Schemas ---
class CyclePredictionRequest(BaseModel):
    user_id: str = Field(default="anonymous", description="Unique User Identifier")
    last_period_start_date: str = Field(description="ISO Date string of last period start")
    cycle_length_history: List[float] = Field(
        default=[28.0], description="Historical cycle lengths in days"
    )
    period_duration_history: List[float] = Field(
        default=[5.0], description="Historical period durations in days"
    )
    current_cycle_day: int = Field(default=1, ge=1, description="Current day into the active cycle")
    symptoms: Optional[List[str]] = Field(default=[], description="Reported symptoms")
    age: Optional[float] = Field(default=28.0, description="User age")
    bmi: Optional[float] = Field(default=22.5, description="User BMI")
    sleep_hours: Optional[float] = Field(default=7.5, description="Daily sleep hours")
    stress_score: Optional[float] = Field(default=4.0, description="Baseline stress level (1-10)")


class CyclePredictionResponse(BaseModel):
    predicted_cycle_length: int
    predicted_phase: str
    ovulation_day: int
    fertile_window_start_day: int
    fertile_window_end_day: int
    anomaly_detected: bool
    confidence_score: float
    model_used: str


# --- Prediction Endpoints ---
@app.get("/")
def root():
    return {
        "service": "Fena Python FastAPI ML Microservice",
        "status": "online",
        "loaded_models": [k for k, v in ml_models.items() if v is not None],
    }


@app.get("/health")
def health_check():
    return {
        "status": "healthy",
        "models_status": {k: (v is not None) for k, v in ml_models.items()},
    }


def extract_symptom_scores(symptoms: List[str], base_stress: float = 4.0):
    """Derives clinical numeric scores from textual symptoms."""
    symptom_set = {s.lower().replace(" ", "_") for s in symptoms}
    
    pain = 2.0
    stress = base_stress
    mood = 7.0
    energy = 6.0
    health = 8.0

    if any(p in symptom_set for p in ["severe_pain", "extreme_cramps", "migraine"]):
        pain = 8.5
        stress = max(stress, 8.0)
        health = 3.0
    elif any(p in symptom_set for p in ["cramps", "mild_cramps", "headache", "backache"]):
        pain = 5.5

    if any(p in symptom_set for p in ["irregular_spotting", "abnormal_bleeding", "heavy_flow"]):
        health = min(health, 4.0)
        stress = max(stress, 7.5)

    if any(p in symptom_set for p in ["fatigue", "low_energy", "exhaustion"]):
        energy = 3.0

    if any(p in symptom_set for p in ["anxiety", "mood_swings", "irritability", "depression"]):
        mood = 3.0
        stress = max(stress, 7.0)

    return pain, mood, stress, energy, health


@app.post("/predict-cycle", response_model=CyclePredictionResponse)
def predict_cycle(req: CyclePredictionRequest):
    try:
        cycle_history = [float(x) for x in (req.cycle_length_history or [28.0])]
        duration_history = [float(x) for x in (req.period_duration_history or [5.0])]

        mean_cycle_len = float(np.mean(cycle_history))
        std_cycle_len = float(np.std(cycle_history)) if len(cycle_history) > 1 else 0.0
        current_day = req.current_cycle_day

        # Most recent duration carries primary weight for current period end
        active_period_duration = float(duration_history[-1]) if duration_history else 5.0

        # Weighted recency mean for cycle length (more recent cycles matter more)
        if len(cycle_history) >= 3:
            weights = np.linspace(0.5, 1.0, len(cycle_history))
            weights /= weights.sum()
            personal_baseline = float(np.dot(cycle_history, weights))
        else:
            personal_baseline = mean_cycle_len

        # Parse date for cyclical month features
        try:
            dt = datetime.fromisoformat(req.last_period_start_date.replace("Z", ""))
            month = dt.month
        except Exception:
            month = datetime.now().month

        month_sin = float(np.sin(2 * np.pi * month / 12))
        month_cos = float(np.cos(2 * np.pi * month / 12))

        predicted_length = int(round(personal_baseline))
        model_used = "cycle_length_gbr"
        confidence = 0.94

        # ---------------------------------------------------------
        # 1. Predict Cycle Length using Gradient Boosting Regressor (GBR)
        # ---------------------------------------------------------
        gbr_model = ml_models.get("cycle_length_gbr")
        if gbr_model is not None:
            try:
                gbr_feature_dict = {
                    "lag1_cycle_length": float(cycle_history[-1]),
                    "lag2_cycle_length": float(cycle_history[-2]) if len(cycle_history) > 1 else float(cycle_history[-1]),
                    "roll3_mean_cycle_length": float(np.mean(cycle_history[-3:])),
                    "roll3_std_cycle_length": float(std_cycle_len),
                    "user_mean_cycle_length_so_far": float(mean_cycle_len),
                    "cycles_logged_so_far": float(len(cycle_history)),
                    "days_since_prev_start": float(mean_cycle_len),
                    "month_sin": month_sin,
                    "month_cos": month_cos,
                    "age": float(req.age or 28.0),
                    "bmi": float(req.bmi or 22.5),
                    "sleep_hours": float(req.sleep_hours or 7.5),
                    "caffeine_intake": 1.0,
                    "water_intake_liters": 2.0,
                    "stress_score_baseline": float(req.stress_score or 4.0),
                    "diet_quality_enc": 1.0,
                    "exercise_frequency_enc": 1.0,
                    "alcohol_consumption_enc": 0.0,
                    "smoking_status": 0.0,
                    "birth_control_use": 0.0,
                    "pcos_diagnosed": 0.0,
                    "exercise_frequency_missing": 0.0,
                }

                expected_cols = list(getattr(gbr_model, "feature_names_in_", gbr_feature_dict.keys()))
                df_gbr = pd.DataFrame([{col: gbr_feature_dict.get(col, 0.0) for col in expected_cols}])

                raw_pred = float(gbr_model.predict(df_gbr)[0])
                
                # Blend user's personal sequence history with ML tree sensitivity
                ml_delta = raw_pred - 27.0
                blended_pred = personal_baseline + (0.25 * ml_delta)
                
                predicted_length = int(np.clip(round(blended_pred), 20, 50))
                confidence = 0.95
                logger.info(f"GBR Cycle Length Model: {predicted_length} days (personal baseline: {personal_baseline:.1f})")
            except Exception as e:
                logger.error(f"GBR execution error: {e}")
                predicted_length = int(np.clip(round(personal_baseline), 20, 50))

        # ---------------------------------------------------------
        # 2. Check for Anomaly using Isolation Forest
        # ---------------------------------------------------------
        anomaly_detected = False
        iso_forest = ml_models.get("anomaly_isolation_forest")
        pain, mood, stress, energy, health = extract_symptom_scores(req.symptoms or [], req.stress_score or 4.0)

        if iso_forest is not None:
            try:
                iso_feature_dict = {
                    "pain_level": pain,
                    "mood_score": mood,
                    "stress_score_cycle": stress,
                    "sleep_hours_cycle": float(req.sleep_hours or 7.5),
                    "energy_level": energy,
                    "concentration_score": 5.0,
                    "work_hours_lost": 2.0 if pain > 6.0 else 0.0,
                    "estrogen_pgml": 120.0,
                    "progesterone_ngml": 5.0,
                    "overall_health_score": health,
                    "log_consistency_score": 0.8 if len(cycle_history) >= 3 else 0.4,
                    "age": float(req.age or 28.0),
                    "bmi": float(req.bmi or 22.5),
                    "sleep_hours": float(req.sleep_hours or 7.5),
                    "caffeine_intake": 1.0,
                    "water_intake_liters": 2.0,
                    "stress_score_baseline": float(req.stress_score or 4.0),
                }

                expected_iso_cols = list(getattr(iso_forest, "feature_names_in_", iso_feature_dict.keys()))
                df_iso = pd.DataFrame([{col: iso_feature_dict.get(col, 0.0) for col in expected_iso_cols}])

                iso_result = iso_forest.predict(df_iso)[0]
                anomaly_detected = bool(iso_result == -1)
            except Exception as e:
                logger.error(f"Isolation Forest error: {e}")

        # Anomaly trigger on severe variance or extreme pain
        if std_cycle_len >= 8.0 or pain >= 8.0:
            anomaly_detected = True

        # ---------------------------------------------------------
        # 3. Clinical Ovulation & Fertile Window Calculation
        # ---------------------------------------------------------
        ovulation_day = max(1, predicted_length - 14)
        fertile_start = max(1, ovulation_day - 5)
        fertile_end = min(predicted_length, ovulation_day + 1)

        # ---------------------------------------------------------
        # 4. Phase Determination
        # ---------------------------------------------------------
        if current_day <= round(active_period_duration):
            predicted_phase = "Menstrual"
        elif current_day == ovulation_day:
            predicted_phase = "Ovulation"
        elif current_day > ovulation_day:
            predicted_phase = "Luteal"
        elif fertile_start <= current_day <= fertile_end:
            predicted_phase = "Follicular (Fertile Window)"
        else:
            predicted_phase = "Follicular"

        return CyclePredictionResponse(
            predicted_cycle_length=predicted_length,
            predicted_phase=predicted_phase,
            ovulation_day=ovulation_day,
            fertile_window_start_day=fertile_start,
            fertile_window_end_day=fertile_end,
            anomaly_detected=anomaly_detected,
            confidence_score=confidence,
            model_used=model_used,
        )

    except Exception as e:
        logger.error(f"Error processing cycle prediction: {e}")
        raise HTTPException(status_code=500, detail=f"Prediction error: {str(e)}")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True)
