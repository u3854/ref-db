"""SigLIP semantic image and text embedding wrapper with local project model caching."""

from __future__ import annotations

import gc
import logging
import threading
import time
from typing import Sequence

import numpy as np
import torch
from PIL import Image
from transformers import AutoModel, AutoProcessor

from backend.config import Settings, settings

logger = logging.getLogger(__name__)


def detect_device_and_dtype() -> tuple[str, torch.dtype]:
    if torch.cuda.is_available():
        return "cuda", torch.float16
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        return "mps", torch.float16
    return "cpu", torch.float32


class SigLIPEmbedder:
    """Lazy-loading, thread-safe SigLIP embedder pinned to project-local HF cache."""

    def __init__(self, cfg: Settings = settings) -> None:
        self.cfg = cfg
        self._lock = threading.Lock()
        self._processor = None
        self._model = None
        self._device: str | None = None
        self._dtype: torch.dtype | None = None
        self._embed_dim: int = 768
        self._last_used: float = 0.0
        self._idle_timer: threading.Timer | None = None

    @property
    def is_loaded(self) -> bool:
        return self._model is not None

    def _schedule_idle_unload_locked(self) -> None:
        if self._idle_timer is not None:
            self._idle_timer.cancel()
            self._idle_timer = None
        delay = getattr(self.cfg, "gpu_idle_unload_seconds", 0)
        if delay <= 0 or self._device != "cuda":
            return
        timer = threading.Timer(float(delay), self._unload_if_idle)
        timer.daemon = True
        timer.start()
        self._idle_timer = timer

    def _unload_if_idle(self) -> None:
        delay = getattr(self.cfg, "gpu_idle_unload_seconds", 0)
        if delay <= 0:
            return
        with self._lock:
            if self._model is None:
                return
            if time.monotonic() - self._last_used < float(delay) - 0.5:
                self._schedule_idle_unload_locked()
                return
            self._unload_locked()

    def _unload_locked(self) -> None:
        if self._idle_timer is not None:
            self._idle_timer.cancel()
            self._idle_timer = None
        self._model = None
        self._processor = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    def unload(self) -> None:
        """Release model weights from VRAM/memory immediately."""
        with self._lock:
            self._unload_locked()

    def get_device_info(self) -> dict:
        device, dtype = (
            (self._device, self._dtype)
            if self._device is not None
            else detect_device_and_dtype()
        )
        info: dict = {
            "device": device,
            "dtype": str(dtype).replace("torch.", ""),
            "loaded": self.is_loaded,
            "gpu_name": None,
            "vram_total_mb": None,
        }
        if device == "cuda" and torch.cuda.is_available():
            props = torch.cuda.get_device_properties(0)
            info["gpu_name"] = props.name
            info["vram_total_mb"] = int(props.total_memory // (1024 * 1024))
        return info

    def _load_pretrained(
        self,
        cache_dir: str,
        dtype: torch.dtype,
        local_files_only: bool,
    ) -> tuple:
        processor = AutoProcessor.from_pretrained(
            self.cfg.siglip_model_id,
            cache_dir=cache_dir,
            local_files_only=local_files_only,
        )
        try:
            model = AutoModel.from_pretrained(
                self.cfg.siglip_model_id,
                dtype=dtype,
                cache_dir=cache_dir,
                local_files_only=local_files_only,
            )
        except TypeError:
            model = AutoModel.from_pretrained(
                self.cfg.siglip_model_id,
                torch_dtype=dtype,
                cache_dir=cache_dir,
                local_files_only=local_files_only,
            )
        return processor, model

    def _ensure_loaded(self) -> None:
        if self._model is not None and self._processor is not None:
            return
        with self._lock:
            if self._model is not None and self._processor is not None:
                return
            self.cfg.ensure_dirs_and_env()
            cache_dir = str(self.cfg.hf_cache_dir.resolve())
            device, dtype = detect_device_and_dtype()

            if getattr(self.cfg, "hf_prefer_local_cache", True):
                try:
                    processor, model = self._load_pretrained(
                        cache_dir=cache_dir,
                        dtype=dtype,
                        local_files_only=True,
                    )
                except (OSError, ValueError) as exc:
                    logger.info(
                        "Local cache miss for %s (%s); fetching from Hugging Face Hub.",
                        self.cfg.siglip_model_id,
                        exc,
                    )
                    processor, model = self._load_pretrained(
                        cache_dir=cache_dir,
                        dtype=dtype,
                        local_files_only=False,
                    )
            else:
                processor, model = self._load_pretrained(
                    cache_dir=cache_dir,
                    dtype=dtype,
                    local_files_only=False,
                )

            model = model.to(device)
            model.eval()

            self._processor = processor
            self._model = model
            self._device = device
            self._dtype = dtype
            self._last_used = time.monotonic()
            self._schedule_idle_unload_locked()

    def warmup(self) -> None:
        self._ensure_loaded()
        with self._lock:
            self._last_used = time.monotonic()
            self._schedule_idle_unload_locked()

    @staticmethod
    def _l2_normalize(feats: torch.Tensor) -> np.ndarray:
        feats = feats / feats.norm(dim=-1, keepdim=True).clamp(min=1e-12)
        return feats.float().cpu().numpy().astype(np.float32, copy=False)

    @torch.no_grad()
    def _embed_image_chunk(self, images: Sequence[Image.Image]) -> np.ndarray:
        with self._lock:
            if self._processor is None or self._model is None:
                return np.zeros((0, self._embed_dim), dtype=np.float32)
            assert self._device is not None and self._dtype is not None
            inputs = self._processor(images=list(images), return_tensors="pt").to(self._device)
            if self._dtype == torch.float16 and "pixel_values" in inputs:
                inputs["pixel_values"] = inputs["pixel_values"].to(torch.float16)
            feats = self._model.get_image_features(**inputs)
            self._last_used = time.monotonic()
            self._schedule_idle_unload_locked()
        # Handle transformers BaseModelOutputWithPooling vs Tensor across versions
        if not isinstance(feats, torch.Tensor):
            feats = feats.pooler_output if hasattr(feats, "pooler_output") else feats[0]
        arr = self._l2_normalize(feats)
        if arr.ndim == 2 and arr.shape[1] > 0:
            self._embed_dim = int(arr.shape[1])
        return arr

    def embed_images(self, images: Sequence[Image.Image]) -> np.ndarray:
        """Compute L2-normalized float32 embeddings (N, D), shrinking batch on CUDA OOM."""
        if not images:
            return np.zeros((0, self._embed_dim), dtype=np.float32)

        self._ensure_loaded()
        try:
            res = self._embed_image_chunk(images)
            if len(res) == 0:
                self._ensure_loaded()
                res = self._embed_image_chunk(images)
            return res
        except torch.OutOfMemoryError:
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            if len(images) == 1:
                raise
            mid = len(images) // 2
            left = self.embed_images(images[:mid])
            right = self.embed_images(images[mid:])
            return np.vstack([left, right])

    @torch.no_grad()
    def embed_text(self, query: str) -> np.ndarray:
        """Compute L2-normalized float32 text embedding (D,)."""
        for _ in range(2):
            self._ensure_loaded()
            with self._lock:
                if self._processor is None or self._model is None:
                    continue
                assert self._device is not None
                inputs = self._processor(
                    text=[query],
                    padding="max_length",
                    max_length=64,
                    truncation=True,
                    return_tensors="pt",
                ).to(self._device)
                feats = self._model.get_text_features(**inputs)
                self._last_used = time.monotonic()
                self._schedule_idle_unload_locked()
                break
        else:
            raise RuntimeError("SigLIP model failed to remain loaded for text embedding.")
        if not isinstance(feats, torch.Tensor):
            feats = feats.pooler_output if hasattr(feats, "pooler_output") else feats[0]
        arr = self._l2_normalize(feats)[0]
        if arr.ndim == 1 and arr.shape[0] > 0:
            self._embed_dim = int(arr.shape[0])
        return arr
