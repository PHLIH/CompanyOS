/**
 * The Paste source: the clipboard's image becomes a cache PNG and goes to
 * `onPick` as a picked photo does; an empty clipboard is a toast, not a file.
 * Every native module is a stub.
 */
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create } from 'react-test-renderer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let clipboardImage: { data: string } | null = null;
const writes: Array<{ uri: string; data: string; encoding: string }> = [];
const toastErrors: string[] = [];

mock.module('expo-clipboard', () => ({ getImageAsync: async () => clipboardImage }));
mock.module('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///synthetic/cache/',
  EncodingType: { Base64: 'base64' },
  writeAsStringAsync: async (uri: string, data: string, options: { encoding: string }) => {
    writes.push({ uri, data, encoding: options.encoding });
  },
}));
mock.module('expo-image-picker', () => ({}));
mock.module('expo-document-picker', () => ({}));
mock.module('@/components/kortix/toast-provider', () => ({
  useToast: () => ({ error: (message: string) => toastErrors.push(message) }),
}));

let useAttachmentPicker: typeof import('./useAttachmentPicker').useAttachmentPicker;
beforeAll(async () => {
  ({ useAttachmentPicker } = await import('./useAttachmentPicker'));
});
beforeEach(() => {
  clipboardImage = null;
  writes.length = 0;
  toastErrors.length = 0;
});

async function paste() {
  const picked: unknown[][] = [];
  let open: ((source: 'paste') => void) | undefined;
  function Probe() {
    open = useAttachmentPicker((files) => picked.push(files), () => {});
    return null;
  }
  await act(async () => {
    create(<Probe />);
  });
  await act(async () => {
    open!('paste');
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
  return picked;
}

test('a copied image attaches as a PNG file from the cache directory', async () => {
  clipboardImage = { data: 'data:image/png;base64,iVBORw0KGgo=' };
  const picked = await paste();
  expect(writes).toHaveLength(1);
  expect(writes[0]!.data).toBe('iVBORw0KGgo=');
  expect(writes[0]!.encoding).toBe('base64');
  expect(writes[0]!.uri).toMatch(/^file:\/\/\/synthetic\/cache\/pasted_\d+\.png$/);
  expect(picked).toEqual([
    [{ uri: writes[0]!.uri, name: writes[0]!.uri.split('/').pop(), mimeType: 'image/png', size: undefined, isImage: true }],
  ]);
  expect(toastErrors).toEqual([]);
});

test('an empty clipboard attaches nothing and says so', async () => {
  const picked = await paste();
  expect(picked).toEqual([]);
  expect(writes).toEqual([]);
  expect(toastErrors).toEqual(['Unable to paste the image. Copy it again, then try again.']);
});
