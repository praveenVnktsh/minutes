import { describe, expect, mock, test } from 'bun:test';

const calls: { command: string; args: unknown }[] = [];
mock.module('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args: unknown) => {
    calls.push({ command, args });
    return 'minutes-img://localhost/0123456789abcdef0123456789abcdef.png';
  },
}));

const {
  isImagePath,
  routeImageDrop,
  setImageDropHandler,
  uploadNoteImage,
  wantsImageDrop,
} = await import('./noteImages');

describe('note images', () => {
  test('a pasted image is sent to Rust as raw bytes', async () => {
    calls.length = 0;
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    const url = await uploadNoteImage(file);
    expect(url).toStartWith('minutes-img://localhost/');
    expect(calls[0].command).toBe('save_note_image');
    expect(calls[0].args).toBeInstanceOf(Uint8Array);
    expect(Array.from(calls[0].args as Uint8Array)).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test('only image files dropped while an editor is open go to the notes', () => {
    expect(isImagePath('/a/Screenshot 1.PNG')).toBe(true);
    expect(isImagePath('/a/photo.jpeg')).toBe(true);
    expect(isImagePath('/a/call.m4a')).toBe(false);

    expect(routeImageDrop(['/a/x.png'])).toBe(false); // no editor open

    const received: string[][] = [];
    const unregister = setImageDropHandler((paths) => received.push(paths));
    expect(wantsImageDrop(['/a/x.png', '/a/y.gif'])).toBe(true);
    expect(wantsImageDrop(['/a/x.png', '/a/call.m4a'])).toBe(false); // audio still imports
    expect(wantsImageDrop([])).toBe(false);
    expect(routeImageDrop(['/a/call.m4a'])).toBe(false);
    expect(routeImageDrop(['/a/x.png'])).toBe(true);
    expect(received).toEqual([['/a/x.png']]);

    unregister();
    expect(routeImageDrop(['/a/x.png'])).toBe(false);
  });

  test('a stale unregister does not remove a newer editor', () => {
    const first = setImageDropHandler(() => {});
    const second = setImageDropHandler(() => {});
    first();
    expect(wantsImageDrop(['/a/x.png'])).toBe(true);
    second();
  });

});
