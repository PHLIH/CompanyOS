import { socialMetadata } from '@/lib/seo/metadata';
import { CANONICAL_ORIGIN } from '@kortix/ui/internal/lib/site-metadata';
import type { Metadata } from 'next';

import { getStory, storiesIndex, storyPath, storyShareImage, type StorySlug } from './registry';

/**
 * A story page's metadata: its title, description, canonical URL and share
 * card. English only: every locale's copy of the page names the English URL
 * as canonical.
 */
export function storyMetadata(slug: StorySlug): Metadata {
  const story = getStory(slug);
  const url = `${CANONICAL_ORIGIN}${storyPath(slug)}`;
  return {
    title: story.metaTitle,
    description: story.description,
    alternates: { canonical: url },
    ...socialMetadata(story.title, story.description, url, storyShareImage(slug, story.title)),
  };
}

/** The index page's metadata. */
export function storiesIndexMetadata(): Metadata {
  const url = `${CANONICAL_ORIGIN}/stories`;
  return {
    title: storiesIndex.title,
    description: storiesIndex.description,
    alternates: { canonical: url },
    ...socialMetadata(storiesIndex.title, storiesIndex.description, url),
  };
}
