/**
 * useAttachmentPicker — opens one attach source directly: the camera, the
 * photo library, the file browser, or the image on the clipboard. `AttachSheet` is the chooser in front of
 * it; there is no native action sheet or alert in between.
 *
 * Picked files go to `onPick`; nothing is uploaded here (see
 * `lib/session/attachments.ts`). The photo library needs no permission on
 * either platform (PHPicker / Android photo picker). The camera does:
 * `onCameraDenied` fires when the user has refused it.
 *
 * If Android kills the host activity mid-pick, this hook's in-flight call
 * never resolves; `useRecoverPendingPick` (`useRecoverPendingPick.ts`)
 * recovers the result on the next mount instead.
 */
import { useCallback } from 'react';
import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';

import { useToast } from '@/components/kortix/toast-provider';
import {
  documentAssetToFile,
  imageAssetToFile,
  type AttachSourceId,
} from '@/lib/session/attach-sources';
import type { AttachedFile } from '@/lib/session/attachments';

const OPEN_FAILED: Record<AttachSourceId, string> = {
  camera: 'Unable to open the camera. Try again.',
  photos: 'Unable to open your photos. Try again.',
  files: 'Unable to open your files. Try again.',
  paste: 'Unable to paste the image. Copy it again, then try again.',
};

/**
 * The clipboard's image as a cache file: the attachment pipeline reads a
 * local file URI (`readLocalBlob`), as it does a picked photo. Reading the
 * image is what asks for paste permission on iOS, so it runs only on a tap.
 */
async function pastedImageFile(): Promise<AttachedFile> {
  const image = await Clipboard.getImageAsync({ format: 'png' });
  if (!image?.data) throw new Error('The clipboard holds no image.');
  const name = `pasted_${Date.now()}.png`;
  const uri = `${FileSystem.cacheDirectory}${name}`;
  await FileSystem.writeAsStringAsync(uri, image.data.replace(/^data:[^,]*,/, ''), {
    encoding: FileSystem.EncodingType.Base64,
  });
  return imageAssetToFile({ uri, fileName: name, mimeType: 'image/png' });
}

export function useAttachmentPicker(
  onPick: (files: AttachedFile[]) => void,
  onCameraDenied: () => void,
): (source: AttachSourceId) => void {
  const toast = useToast();

  return useCallback(
    (source: AttachSourceId) => {
      const run = async () => {
        if (source === 'paste') {
          onPick([await pastedImageFile()]);
          return;
        }

        if (source === 'camera') {
          const { granted } = await ImagePicker.requestCameraPermissionsAsync();
          if (!granted) {
            onCameraDenied();
            return;
          }
          const result = await ImagePicker.launchCameraAsync({ quality: 0.9 });
          if (result.canceled) return;
          onPick([imageAssetToFile(result.assets[0], `photo_${Date.now()}.jpg`)]);
          return;
        }

        if (source === 'photos') {
          const result = await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ['images'],
            allowsMultipleSelection: true,
            quality: 0.9,
          });
          if (result.canceled) return;
          onPick(result.assets.map((asset) => imageAssetToFile(asset)));
          return;
        }

        const result = await DocumentPicker.getDocumentAsync({
          multiple: true,
          copyToCacheDirectory: true,
        });
        if (result.canceled) return;
        onPick(result.assets.map(documentAssetToFile));
      };

      // A picker throws when the device has no such source (no camera on a
      // simulator) or when another picker is still open.
      run().catch(() => toast.error(OPEN_FAILED[source]));
    },
    [onPick, onCameraDenied, toast],
  );
}
