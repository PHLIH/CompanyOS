import { GoHomeStory } from '@/features/marketing/stories/go-home/go-home-story';
import { getStory, storyPath } from '@/features/marketing/stories/registry';
import { socialMetadata } from '@/lib/seo/metadata';
import { CANONICAL_ORIGIN } from '@kortix/ui/internal/lib/site-metadata';
import type { Metadata } from 'next';

const story = getStory('go-home');
const url = `${CANONICAL_ORIGIN}${storyPath('go-home')}`;

// English only: every locale's copy of the page names the English URL as canonical.
export const metadata: Metadata = {
  title: story.title,
  description: story.description,
  alternates: { canonical: url },
  ...socialMetadata(story.title, story.description, url),
};

export default function Page() {
  return <GoHomeStory />;
}
