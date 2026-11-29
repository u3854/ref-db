import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, Crop, Loader2, RotateCcw, X } from "lucide-react";

export interface NormalizedCropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ImageCropModalProps {
  file: File;
  initialRect?: NormalizedCropRect | null;
  isAlreadyCropped?: boolean;
  onApply: (croppedFile: File, cropRect: NormalizedCropRect) => void;
  onSaveAsCopy?: (croppedFile: File, cropRect: NormalizedCropRect) => void;
  onResetOriginal?: () => void;
  onCancel: () => void;
}

interface AspectPreset {
  id: string;
  label: string;
  ratio: number | null;
}

const ASPECT_PRESETS: AspectPreset[] = [
  { id: "free", label: "Free", ratio: null },
  { id: "1:1", label: "1:1", ratio: 1 },
  { id: "3:4", label: "3:4", ratio: 3 / 4 },
  { id: "4:3", label: "4:3", ratio: 4 / 3 },
  { id: "2:3", label: "2:3", ratio: 2 / 3 },
  { id: "16:9", label: "16:9", ratio: 16 / 9 },
];

type DragHandle = "move" | "draw" | "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

interface DragSession {
  handle: DragHandle;
  startClientX: number;
  startClientY: number;
  startRect: NormalizedCropRect;
  bounds: DOMRect;
  anchorX: number;
  anchorY: number;
}

const FULL_RECT: NormalizedCropRect = { x: 0, y: 0, w: 1, h: 1 };

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value));
}

function getMinNormSize(naturalSize: { w: number; h: number }): { minW: number; minH: number } {
  if (naturalSize.w <= 0 || naturalSize.h <= 0) {
    return { minW: 0.04, minH: 0.04 };
  }
  return {
    minW: Math.min(1, Math.max(16 / naturalSize.w, 0.02)),
    minH: Math.min(1, Math.max(16 / naturalSize.h, 0.02)),
  };
}

function fitRectToAspect(
  rect: NormalizedCropRect,
  pixelAspect: number | null,
  naturalSize: { w: number; h: number }
): NormalizedCropRect {
  if (pixelAspect === null || naturalSize.w <= 0 || naturalSize.h <= 0) {
    return rect;
  }
  const normRatio = pixelAspect * (naturalSize.h / naturalSize.w);
  const { minW, minH } = getMinNormSize(naturalSize);

  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;

  let w = rect.w;
  let h = w / normRatio;
  if (h > rect.h) {
    h = rect.h;
    w = h * normRatio;
  }

  if (w < minW) {
    w = minW;
    h = w / normRatio;
  }
  if (h < minH) {
    h = minH;
    w = h * normRatio;
  }

  const maxW = Math.min(1, normRatio);
  const maxH = maxW / normRatio;
  if (w > maxW || h > maxH) {
    w = maxW;
    h = maxH;
  }

  const x = clamp(cx - w / 2, 0, 1 - w);
  const y = clamp(cy - h / 2, 0, 1 - h);
  return { x, y, w, h };
}

function buildOutputFilename(originalName: string, outMime: string, isCopy: boolean): string {
  const baseName = originalName.trim() || "image.png";
  const dotIdx = baseName.lastIndexOf(".");
  const stem = dotIdx > 0 ? baseName.slice(0, dotIdx) : baseName;
  const origExt = dotIdx > 0 ? baseName.slice(dotIdx).toLowerCase() : "";
  const suffix = isCopy ? "-crop" : "";

  if (outMime === "image/jpeg") {
    const ext = origExt === ".jpeg" ? ".jpeg" : ".jpg";
    return `${stem}${suffix}${ext}`;
  }
  return `${stem}${suffix}.png`;
}

export function ImageCropModal({
  file,
  initialRect,
  isAlreadyCropped = false,
  onApply,
  onSaveAsCopy,
  onResetOriginal,
  onCancel,
}: ImageCropModalProps) {
  const [imageUrl, setImageUrl] = useState<string>("");
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [cropRect, setCropRect] = useState<NormalizedCropRect>(initialRect ?? FULL_RECT);
  const [aspectRatio, setAspectRatio] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setImageUrl(url);
    setNaturalSize({ w: 0, h: 0 });
    setCropRect(initialRect ?? FULL_RECT);
    setAspectRatio(null);
    setError(null);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file, initialRect]);

  const handleSelectAspect = (ratio: number | null) => {
    setAspectRatio(ratio);
    if (ratio !== null && naturalSize.w > 0 && naturalSize.h > 0) {
      setCropRect((prev) => fitRectToAspect(prev, ratio, naturalSize));
    }
  };

  const handlePointerMove = useCallback(
    (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || naturalSize.w <= 0 || naturalSize.h <= 0) return;

      const { bounds, startClientX, startClientY, startRect, handle } = drag;
      if (bounds.width <= 0 || bounds.height <= 0) return;

      const dx = (e.clientX - startClientX) / bounds.width;
      const dy = (e.clientY - startClientY) / bounds.height;
      const { minW, minH } = getMinNormSize(naturalSize);
      const normRatio =
        aspectRatio !== null ? aspectRatio * (naturalSize.h / naturalSize.w) : null;

      if (handle === "move") {
        setCropRect({
          ...startRect,
          x: clamp(startRect.x + dx, 0, 1 - startRect.w),
          y: clamp(startRect.y + dy, 0, 1 - startRect.h),
        });
        return;
      }

      if (handle === "draw") {
        if (Math.hypot(e.clientX - startClientX, e.clientY - startClientY) < 4) {
          return;
        }
        const curX = clamp((e.clientX - bounds.left) / bounds.width, 0, 1);
        const curY = clamp((e.clientY - bounds.top) / bounds.height, 0, 1);
        const sx = drag.anchorX;
        const sy = drag.anchorY;
        const dirX = curX >= sx ? 1 : -1;
        const dirY = curY >= sy ? 1 : -1;
        const availW = dirX > 0 ? 1 - sx : sx;
        const availH = dirY > 0 ? 1 - sy : sy;

        if (normRatio === null) {
          let w = Math.max(minW, Math.abs(curX - sx));
          let h = Math.max(minH, Math.abs(curY - sy));
          w = Math.min(w, availW);
          h = Math.min(h, availH);
          const x = dirX > 0 ? sx : sx - w;
          const y = dirY > 0 ? sy : sy - h;
          if (w >= minW && h >= minH) {
            setCropRect({ x: clamp(x, 0, 1 - w), y: clamp(y, 0, 1 - h), w, h });
          }
          return;
        }

        const rawW = Math.abs(curX - sx);
        const rawH = Math.abs(curY - sy);
        let w = rawW / normRatio >= rawH ? rawW : rawH * normRatio;
        let h = w / normRatio;
        if (w > availW) {
          w = availW;
          h = w / normRatio;
        }
        if (h > availH) {
          h = availH;
          w = h * normRatio;
        }
        if (w >= minW && h >= minH) {
          const x = dirX > 0 ? sx : sx - w;
          const y = dirY > 0 ? sy : sy - h;
          setCropRect({ x: clamp(x, 0, 1 - w), y: clamp(y, 0, 1 - h), w, h });
        }
        return;
      }

      // Edge-only handles (n, s, w, e)
      if (handle === "n" || handle === "s" || handle === "w" || handle === "e") {
        if (normRatio === null) {
          let { x, y, w, h } = startRect;
          if (handle === "n") {
            const nextY = clamp(startRect.y + dy, 0, startRect.y + startRect.h - minH);
            h = startRect.y + startRect.h - nextY;
            y = nextY;
          } else if (handle === "s") {
            h = clamp(startRect.h + dy, minH, 1 - startRect.y);
          } else if (handle === "w") {
            const nextX = clamp(startRect.x + dx, 0, startRect.x + startRect.w - minW);
            w = startRect.x + startRect.w - nextX;
            x = nextX;
          } else if (handle === "e") {
            w = clamp(startRect.w + dx, minW, 1 - startRect.x);
          }
          setCropRect({ x, y, w, h });
          return;
        }

        // Aspect-locked edge resize: keep opposite edge fixed, center perpendicular axis
        const cx = startRect.x + startRect.w / 2;
        const cy = startRect.y + startRect.h / 2;
        if (handle === "n" || handle === "s") {
          const anchorY = handle === "n" ? startRect.y + startRect.h : startRect.y;
          const availH = handle === "n" ? anchorY : 1 - anchorY;
          const maxHByWidth = 1 / normRatio;
          const targetH = handle === "n" ? startRect.h - dy : startRect.h + dy;
          let h = clamp(targetH, minH, Math.min(availH, maxHByWidth));
          let w = h * normRatio;
          if (w < minW) {
            w = Math.min(minW, 1);
            h = w / normRatio;
          }
          const x = clamp(cx - w / 2, 0, 1 - w);
          const y = handle === "n" ? anchorY - h : anchorY;
          setCropRect({ x, y, w, h });
        } else {
          const anchorX = handle === "w" ? startRect.x + startRect.w : startRect.x;
          const availW = handle === "w" ? anchorX : 1 - anchorX;
          const maxWByHeight = normRatio;
          const targetW = handle === "w" ? startRect.w - dx : startRect.w + dx;
          let w = clamp(targetW, minW, Math.min(availW, maxWByHeight));
          let h = w / normRatio;
          if (h < minH) {
            h = Math.min(minH, 1);
            w = h * normRatio;
          }
          const y = clamp(cy - h / 2, 0, 1 - h);
          const x = handle === "w" ? anchorX - w : anchorX;
          setCropRect({ x, y, w, h });
        }
        return;
      }

      // Corner handles (nw, ne, sw, se)
      const isWest = handle === "nw" || handle === "sw";
      const isNorth = handle === "nw" || handle === "ne";
      const anchorX = isWest ? startRect.x + startRect.w : startRect.x;
      const anchorY = isNorth ? startRect.y + startRect.h : startRect.y;
      const availW = isWest ? anchorX : 1 - anchorX;
      const availH = isNorth ? anchorY : 1 - anchorY;

      if (normRatio === null) {
        const w = clamp(isWest ? startRect.w - dx : startRect.w + dx, minW, availW);
        const h = clamp(isNorth ? startRect.h - dy : startRect.h + dy, minH, availH);
        const x = isWest ? anchorX - w : anchorX;
        const y = isNorth ? anchorY - h : anchorY;
        setCropRect({ x, y, w, h });
        return;
      }

      const rawW = clamp(isWest ? startRect.w - dx : startRect.w + dx, minW, availW);
      const rawH = clamp(isNorth ? startRect.h - dy : startRect.h + dy, minH, availH);
      const wChange = Math.abs(rawW - startRect.w);
      const hChangeAsW = Math.abs(rawH - startRect.h) * normRatio;

      let w = wChange >= hChangeAsW ? rawW : rawH * normRatio;
      let h = w / normRatio;

      if (w > availW) {
        w = availW;
        h = w / normRatio;
      }
      if (h > availH) {
        h = availH;
        w = h * normRatio;
      }
      if (w < minW) {
        w = Math.min(minW, availW);
        h = w / normRatio;
      }
      if (h < minH) {
        h = Math.min(minH, availH);
        w = h * normRatio;
      }

      const x = isWest ? anchorX - w : anchorX;
      const y = isNorth ? anchorY - h : anchorY;
      setCropRect({ x, y, w, h });
    },
    [aspectRatio, naturalSize]
  );

  const handlePointerUp = useCallback(() => {
    dragRef.current = null;
  }, []);

  useEffect(() => {
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [handlePointerMove, handlePointerUp]);

  const startDrag = (e: React.PointerEvent, handle: DragHandle) => {
    if (e.button !== 0 || !imgRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const bounds = imgRef.current.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;

    const anchorX = clamp((e.clientX - bounds.left) / bounds.width, 0, 1);
    const anchorY = clamp((e.clientY - bounds.top) / bounds.height, 0, 1);

    dragRef.current = {
      handle,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startRect: cropRect,
      bounds,
      anchorX,
      anchorY,
    };
  };

  const pixelRect = {
    x: Math.round(cropRect.x * naturalSize.w),
    y: Math.round(cropRect.y * naturalSize.h),
    w:
      naturalSize.w > 0
        ? Math.max(
            1,
            Math.min(
              naturalSize.w - Math.round(cropRect.x * naturalSize.w),
              Math.round(cropRect.w * naturalSize.w)
            )
          )
        : 0,
    h:
      naturalSize.h > 0
        ? Math.max(
            1,
            Math.min(
              naturalSize.h - Math.round(cropRect.y * naturalSize.h),
              Math.round(cropRect.h * naturalSize.h)
            )
          )
        : 0,
  };

  const isFullImage =
    naturalSize.w > 0 &&
    pixelRect.x === 0 &&
    pixelRect.y === 0 &&
    pixelRect.w === naturalSize.w &&
    pixelRect.h === naturalSize.h;

  const exportCroppedFile = useCallback(
    async (isCopy: boolean): Promise<File> => {
      const bitmap = await createImageBitmap(file);
      try {
        const bw = bitmap.width;
        const bh = bitmap.height;
        const sx = clamp(Math.round(cropRect.x * bw), 0, Math.max(0, bw - 1));
        const sy = clamp(Math.round(cropRect.y * bh), 0, Math.max(0, bh - 1));
        const sw = clamp(Math.round(cropRect.w * bw), 1, bw - sx);
        const sh = clamp(Math.round(cropRect.h * bh), 1, bh - sy);

        const canvas = document.createElement("canvas");
        canvas.width = sw;
        canvas.height = sh;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas context unavailable");
        ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);

        const outMime = file.type === "image/jpeg" ? "image/jpeg" : "image/png";
        const quality = outMime === "image/jpeg" ? 0.95 : undefined;

        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error("Failed to encode cropped image"))),
            outMime,
            quality
          );
        });
        const outName = buildOutputFilename(file.name, outMime, isCopy);
        return new File([blob], outName, { type: outMime, lastModified: Date.now() });
      } finally {
        bitmap.close();
      }
    },
    [cropRect, file]
  );

  const handleConfirm = useCallback(
    async (asCopy: boolean) => {
      if (saving || naturalSize.w <= 0) return;
      setError(null);
      if (!asCopy && isFullImage) {
        if (isAlreadyCropped && onResetOriginal) {
          onResetOriginal();
        } else {
          onCancel();
        }
        return;
      }

      setSaving(true);
      try {
        const nextFile = await exportCroppedFile(asCopy);
        if (asCopy && onSaveAsCopy) {
          onSaveAsCopy(nextFile, cropRect);
        } else {
          onApply(nextFile, cropRect);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to crop image");
      } finally {
        setSaving(false);
      }
    },
    [
      cropRect,
      exportCroppedFile,
      isAlreadyCropped,
      isFullImage,
      naturalSize.w,
      onApply,
      onCancel,
      onResetOriginal,
      onSaveAsCopy,
      saving,
    ]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (saving) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        handleConfirm(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [handleConfirm, onCancel, saving]);

  return (
    <div
      className="modal-backdrop"
      style={{ zIndex: 120 }}
      onClick={() => (!saving ? onCancel() : undefined)}
    >
      <div className="modal-panel crop-modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <Crop size={16} color="#5b8cff" />
            <span
              style={{
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
              title={file.name}
            >
              Crop Image — {file.name || "pasted-image.png"}
            </span>
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={onCancel}
            disabled={saving}
          >
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 12 }}>
          <div className="crop-toolbar">
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 12, color: "var(--text-secondary)", fontWeight: 500 }}>
                Aspect
              </span>
              <div className="segmented-group">
                {ASPECT_PRESETS.map((preset) => {
                  const active =
                    preset.ratio === null
                      ? aspectRatio === null
                      : aspectRatio !== null && Math.abs(aspectRatio - preset.ratio) < 1e-4;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className={`segmented-btn ${active ? "active" : ""}`}
                      onClick={() => handleSelectAspect(preset.ratio)}
                      disabled={saving || naturalSize.w <= 0}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {naturalSize.w > 0 && (
                <span className="badge mono" style={{ fontSize: 11 }}>
                  {pixelRect.w} × {pixelRect.h} px
                  {!isFullImage ? ` (from ${naturalSize.w} × ${naturalSize.h})` : ""}
                </span>
              )}
              <button
                type="button"
                className="btn btn-sm"
                disabled={saving || (isFullImage && aspectRatio === null)}
                onClick={() => {
                  setAspectRatio(null);
                  setCropRect(FULL_RECT);
                }}
                title="Reset crop box to full image"
              >
                <RotateCcw size={12} />
                Reset
              </button>
            </div>
          </div>

          <div className="crop-stage">
            {imageUrl && (
              <div
                className="crop-image-wrap"
                onPointerDown={(e) => startDrag(e, "draw")}
              >
                <img
                  ref={imgRef}
                  src={imageUrl}
                  alt={file.name}
                  draggable={false}
                  onLoad={(e) => {
                    const img = e.currentTarget;
                    const nat = { w: img.naturalWidth, h: img.naturalHeight };
                    setNaturalSize(nat);
                  }}
                />
                {naturalSize.w > 0 && (
                  <div
                    className="crop-box"
                    style={{
                      left: `${cropRect.x * 100}%`,
                      top: `${cropRect.y * 100}%`,
                      width: `${cropRect.w * 100}%`,
                      height: `${cropRect.h * 100}%`,
                    }}
                    onPointerDown={(e) => startDrag(e, "move")}
                  >
                    <div className="crop-grid-v1" />
                    <div className="crop-grid-v2" />
                    <div className="crop-grid-h1" />
                    <div className="crop-grid-h2" />

                    {(["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const).map((dir) => (
                      <div
                        key={dir}
                        className={`crop-handle crop-handle-${dir}`}
                        onPointerDown={(e) => startDrag(e, dir)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {error && (
            <div style={{ fontSize: 12, color: "var(--danger)" }}>{error}</div>
          )}

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 10,
            }}
          >
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              Drag box or handles to adjust · Drag outside to draw a new crop · Enter to apply
            </span>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {isAlreadyCropped && onResetOriginal && (
                <button
                  type="button"
                  className="btn"
                  onClick={onResetOriginal}
                  disabled={saving}
                >
                  Revert Original
                </button>
              )}
              <button
                type="button"
                className="btn"
                onClick={onCancel}
                disabled={saving}
              >
                Cancel
              </button>
              {onSaveAsCopy && (
                <button
                  type="button"
                  className="btn"
                  disabled={saving || naturalSize.w <= 0}
                  onClick={() => handleConfirm(true)}
                  title="Keep the current image and add this cropped region as an extra image to import"
                >
                  <Copy size={14} />
                  Save as Copy
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving || naturalSize.w <= 0}
                onClick={() => handleConfirm(false)}
              >
                {saving ? (
                  <>
                    <Loader2 size={14} className="spin" />
                    Cropping...
                  </>
                ) : (
                  <>
                    <Check size={14} />
                    Apply Crop
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
