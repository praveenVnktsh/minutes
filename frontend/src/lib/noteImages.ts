import { invoke } from '@tauri-apps/api/core';

/**
 * Pictures in meeting notes (Rust: `src/note_images.rs`). Images are saved
 * as files in the app's data folder and the notes refer to them as
 * `minutes-img://localhost/<name>`.
 */

const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp)$/i;

export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.test(path);
}

/** Saves an image pasted or picked in the editor; returns its URL. */
export async function uploadNoteImage(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return invoke<string>('save_note_image', bytes);
}

/** Saves an image file dropped on the window; returns its URL. */
export function saveNoteImageFromPath(path: string): Promise<string> {
  return invoke<string>('save_note_image_from_path', { path });
}

type ImageDropHandler = (paths: string[]) => void;
let dropHandler: ImageDropHandler | null = null;

/**
 * The window's native file drop (used for audio import) hides drops from the
 * editor, so an open editor registers here to receive dropped images.
 * Returns the unregister function.
 */
export function setImageDropHandler(handler: ImageDropHandler): () => void {
  dropHandler = handler;
  return () => {
    if (dropHandler === handler) dropHandler = null;
  };
}

/** Whether dropping `paths` would go to the notes (all images, editor open). */
export function wantsImageDrop(paths: string[] | undefined): boolean {
  return Boolean(dropHandler && paths && paths.length > 0 && paths.every(isImagePath));
}

/** Hands dropped images to the open editor; false if they aren't for it. */
export function routeImageDrop(paths: string[]): boolean {
  if (!wantsImageDrop(paths) || !dropHandler) return false;
  dropHandler(paths);
  return true;
}
