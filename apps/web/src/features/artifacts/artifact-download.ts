import { readArtifactFile, type ArtifactDetail } from '@kortix/sdk';
import { downloadBlob } from '@kortix/ui/internal/lib/utils/download';

/**
 * Save the artifact as stored in Files, at the version on screen. One file downloads as its own
 * bytes; a folder of several files (a page with its assets) downloads as one zip of the folder.
 * The reads go through the artifact's content route, so they need the same access as viewing.
 */
export async function downloadArtifactOriginal(projectId: string, artifact: ArtifactDetail): Promise<void> {
  const version = artifact.version.id ?? undefined;
  const read = (path: string) => readArtifactFile(projectId, artifact.artifact_id, { path, version });
  const name = artifact.path.split('/').filter(Boolean).at(-1) ?? artifact.title;
  const files = artifact.version.files;
  if (files.length > 1) {
    // ponytail: bytes are held in memory to build the zip; stream it if artifacts reach GBs.
    const { default: JSZip } = await import('jszip');
    const zip = new JSZip();
    await Promise.all(files.map(async (file) => zip.file(file.path, await read(file.path))));
    return downloadBlob(await zip.generateAsync({ type: 'blob' }), `${name}.zip`);
  }
  // A single-file artifact's path ends with its entry; a folder takes the entry's extension.
  const single = artifact.path.endsWith(`/${artifact.entry}`);
  downloadBlob(await read(artifact.entry), single ? name : `${name}${artifact.entry.slice(artifact.entry.lastIndexOf('.'))}`);
}
