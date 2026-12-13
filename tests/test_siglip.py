"""Tests for cache-first SigLIP model loading and Hub fallback."""

from pathlib import Path
from unittest.mock import MagicMock, patch

from backend.config import Settings
from backend.ml.siglip import SigLIPEmbedder


def _make_cfg(tmp_path: Path, prefer_local: bool = True) -> Settings:
    return Settings(
        project_root=tmp_path,
        data_dir=tmp_path / "data",
        db_path=tmp_path / "data" / "test.db",
        refs_dir=tmp_path / "data" / "refs",
        thumbs_dir=tmp_path / "data" / "thumbs",
        models_dir=tmp_path / ".models",
        hf_cache_dir=tmp_path / ".models" / "huggingface",
        mediapipe_dir=tmp_path / ".models" / "mediapipe",
        frontend_dist_dir=tmp_path / "frontend" / "dist",
        hf_prefer_local_cache=prefer_local,
    )


def _fake_model() -> MagicMock:
    model = MagicMock()
    model.to.return_value = model
    return model


def test_siglip_uses_local_cache_first_when_available(tmp_path: Path):
    cfg = _make_cfg(tmp_path, prefer_local=True)
    embedder = SigLIPEmbedder(cfg)
    fake_proc = MagicMock()
    fake_model = _fake_model()

    with (
        patch("backend.ml.siglip.AutoProcessor.from_pretrained", return_value=fake_proc) as mock_proc,
        patch("backend.ml.siglip.AutoModel.from_pretrained", return_value=fake_model) as mock_model,
    ):
        embedder.warmup()

    assert embedder.is_loaded
    mock_proc.assert_called_once()
    assert mock_proc.call_args.kwargs["local_files_only"] is True
    mock_model.assert_called_once()
    assert mock_model.call_args.kwargs["local_files_only"] is True
    embedder.unload()


def test_siglip_falls_back_to_hub_on_local_cache_miss(tmp_path: Path):
    cfg = _make_cfg(tmp_path, prefer_local=True)
    embedder = SigLIPEmbedder(cfg)
    fake_proc = MagicMock()
    fake_model = _fake_model()

    def proc_side_effect(*args, **kwargs):
        if kwargs.get("local_files_only"):
            raise OSError("not in local cache")
        return fake_proc

    with (
        patch("backend.ml.siglip.AutoProcessor.from_pretrained", side_effect=proc_side_effect) as mock_proc,
        patch("backend.ml.siglip.AutoModel.from_pretrained", return_value=fake_model) as mock_model,
    ):
        embedder.warmup()

    assert embedder.is_loaded
    assert [call.kwargs["local_files_only"] for call in mock_proc.call_args_list] == [True, False]
    mock_model.assert_called_once()
    assert mock_model.call_args.kwargs["local_files_only"] is False
    embedder.unload()


def test_siglip_respects_disabled_local_cache_preference(tmp_path: Path):
    cfg = _make_cfg(tmp_path, prefer_local=False)
    embedder = SigLIPEmbedder(cfg)
    fake_proc = MagicMock()
    fake_model = _fake_model()

    with (
        patch("backend.ml.siglip.AutoProcessor.from_pretrained", return_value=fake_proc) as mock_proc,
        patch("backend.ml.siglip.AutoModel.from_pretrained", return_value=fake_model) as mock_model,
    ):
        embedder.warmup()

    assert embedder.is_loaded
    mock_proc.assert_called_once()
    assert mock_proc.call_args.kwargs["local_files_only"] is False
    mock_model.assert_called_once()
    assert mock_model.call_args.kwargs["local_files_only"] is False
    embedder.unload()
