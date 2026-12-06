/**
 * The scroll stories: one campaign page each, at `/stories/<slug>`. Each story
 * is its own route folder under `app/[locale]/(public)/stories/`; this list
 * holds what the layout, the metadata and the sitemap read.
 *
 * Add a story: a record here, a folder `stories/<slug>/page.tsx`, and its
 * scene under `features/marketing/stories/`. The middleware already serves
 * every path under `/stories`.
 */
export type Story = {
  slug: string;
  /** The page title. The site template adds "| Kortix". */
  title: string;
  /** The meta description: 155 characters or fewer. */
  description: string;
};

export const STORIES = [
  {
    slug: 'go-home',
    title: 'Tonight, go home',
    description:
      'Hand it an outcome, AI agents run it 24/7. A short story about one evening at the office, lived twice.',
  },
] as const satisfies readonly Story[];

export type StorySlug = (typeof STORIES)[number]['slug'];

export const storyPath = (slug: StorySlug) => `/stories/${slug}`;

export function getStory(slug: StorySlug): Story {
  const story = STORIES.find((s) => s.slug === slug);
  if (!story) throw new Error(`Unknown story: ${slug}`);
  return story;
}

/** The call to action every story shares: the bar and the last frame. */
export const storyActions = {
  start: 'Start for free',
  call: 'Book a call',
} as const;
