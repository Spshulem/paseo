import { useCallback, useEffect } from "react";
import { Image, Pressable, Text, View } from "react-native";
import type { ImageAttachment } from "../shared/contracts";
import type { Styles } from "./ui";

const ALLOWED_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

interface WebBlobLike {
  readonly type: string;
  readonly size: number;
  readonly name?: string;
}

interface WebFileReaderLike {
  result: string | ArrayBuffer | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readAsDataURL(blob: WebBlobLike): void;
}

interface WebInputElementLike {
  type: string;
  accept: string;
  multiple: boolean;
  style: { display?: string };
  files: ArrayLike<WebBlobLike> | null;
  onchange: (() => void) | null;
  click(): void;
  remove(): void;
}

interface WebClipboardItemLike {
  readonly type: string;
  getAsFile(): WebBlobLike | null;
}

interface WebPasteEventLike {
  clipboardData?: {
    items?: ArrayLike<WebClipboardItemLike>;
  } | null;
  preventDefault(): void;
}

interface WebGlobalEnv {
  document?: {
    createElement(tag: string): WebInputElementLike;
    body?: { appendChild(node: WebInputElementLike): void };
    addEventListener(type: string, listener: (e: WebPasteEventLike) => void): void;
    removeEventListener(type: string, listener: (e: WebPasteEventLike) => void): void;
  };
  FileReader?: new () => WebFileReaderLike;
}

function getWebEnv(): WebGlobalEnv {
  return globalThis as unknown as WebGlobalEnv;
}

export function canPickWebImages(): boolean {
  const env = getWebEnv();
  return Boolean(env.document?.createElement && env.FileReader);
}

async function blobToAttachment(blob: WebBlobLike): Promise<ImageAttachment | null> {
  const env = getWebEnv();
  if (!env.FileReader) return null;
  const mime = (blob.type || "").toLowerCase();
  if (!ALLOWED_MIMES.has(mime)) return null;
  if (blob.size > MAX_IMAGE_BYTES) {
    throw new Error("Image is larger than 5 MB — please resize or crop first.");
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new env.FileReader!();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read image data."));
    };
    reader.onerror = () => reject(new Error("Failed to read image file."));
    reader.readAsDataURL(blob);
  });

  const comma = dataUrl.indexOf(",");
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1).trim() : dataUrl.trim();
  if (!base64) return null;

  return {
    id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: blob.name?.slice(0, 100) || "Screenshot",
    mimeType: mime as ImageAttachment["mimeType"],
    data: base64,
  };
}

export function openImageFilePicker(
  onPicked: (added: ImageAttachment[]) => void,
  onError?: (message: string) => void,
) {
  const env = getWebEnv();
  if (!env.document?.createElement) {
    onError?.("File picker is only available in Paseo desktop/web.");
    return;
  }
  const input = env.document.createElement("input");
  input.type = "file";
  input.accept = "image/png,image/jpeg,image/webp,image/gif";
  input.multiple = true;
  input.style.display = "none";
  env.document.body?.appendChild(input);

  input.onchange = () => {
    const files = input.files ? Array.from(input.files).slice(0, MAX_IMAGES) : [];
    input.remove();
    if (files.length === 0) return;
    void (async () => {
      try {
        const converted = await Promise.all(files.map((f) => blobToAttachment(f)));
        const valid = converted.filter((x): x is ImageAttachment => Boolean(x));
        if (valid.length > 0) onPicked(valid);
      } catch (err) {
        onError?.(err instanceof Error ? err.message : "Could not attach image.");
      }
    })();
  };

  input.click();
}

export function useClipboardImagePaste(opts: {
  enabled: boolean;
  onPasteImages: (added: ImageAttachment[]) => void;
  onError?: (message: string) => void;
}) {
  const { enabled, onPasteImages, onError } = opts;

  useEffect(() => {
    const env = getWebEnv();
    if (!enabled || !env.document?.addEventListener) return;

    const handler = (event: WebPasteEventLike) => {
      const items = event.clipboardData?.items ? Array.from(event.clipboardData.items) : [];
      const imageBlobs: WebBlobLike[] = [];
      for (const item of items) {
        if (ALLOWED_MIMES.has((item.type || "").toLowerCase())) {
          const blob = item.getAsFile();
          if (blob) imageBlobs.push(blob);
        }
      }
      if (imageBlobs.length === 0) return;
      event.preventDefault();
      void (async () => {
        try {
          const converted = await Promise.all(
            imageBlobs.slice(0, MAX_IMAGES).map((b) => blobToAttachment(b)),
          );
          const valid = converted.filter((x): x is ImageAttachment => Boolean(x));
          if (valid.length > 0) onPasteImages(valid);
        } catch (err) {
          onError?.(err instanceof Error ? err.message : "Could not paste image.");
        }
      })();
    };

    env.document.addEventListener("paste", handler);
    return () => {
      env.document?.removeEventListener("paste", handler);
    };
  }, [enabled, onPasteImages, onError]);
}

export function mergeImageAttachments(
  prev: ImageAttachment[],
  added: ImageAttachment[],
): ImageAttachment[] {
  return [...prev, ...added].slice(0, MAX_IMAGES);
}

export function ImageStrip({
  images,
  onRemove,
  styles,
  compact = false,
}: {
  images: Array<{
    id?: string;
    name?: string;
    mimeType: string;
    data?: string;
  }>;
  onRemove?: (index: number) => void;
  styles: Styles;
  compact?: boolean;
}) {
  const handleRemove = useCallback(
    (idx: number) => {
      onRemove?.(idx);
    },
    [onRemove],
  );

  if (!images.length) return null;
  const thumbSize = compact ? 54 : 68;

  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingVertical: 2 }}>
      {images.map((img, idx) => (
        <View
          key={img.id ?? `img-${idx}`}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            padding: 4,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: styles.card.borderColor,
            backgroundColor: styles.card.backgroundColor,
          }}
        >
          {img.data ? (
            <Image
              source={{ uri: `data:${img.mimeType};base64,${img.data}` }}
              style={{
                width: thumbSize,
                height: thumbSize,
                borderRadius: 6,
              }}
              resizeMode="cover"
            />
          ) : (
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 6,
                borderRadius: 6,
              }}
            >
              <Text style={styles.caption}>🖼 {img.name || "Attached image"}</Text>
            </View>
          )}
          {onRemove && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Remove ${img.name || "image"}`}
              onPress={() => handleRemove(idx)}
              style={{ paddingHorizontal: 6, paddingVertical: 4 }}
            >
              <Text style={styles.caption}>✕</Text>
            </Pressable>
          )}
        </View>
      ))}
    </View>
  );
}
