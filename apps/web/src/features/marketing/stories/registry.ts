/**
 * The scroll stories: one campaign page each, at `/stories/<slug>`, and the
 * index at `/stories`. Each story is its own route folder under
 * `app/[locale]/(public)/stories/`; this list holds what the index, the
 * metadata and the sitemap read, in index order.
 *
 * Add a story: a record here, a folder `stories/<slug>/page.tsx`, its copy in
 * `<slug>/content.ts`, its scene under `art/`, and its poster and share card
 * in `public/marketing/stories/`. The middleware already serves every path
 * under `/stories`.
 */
export type Story = {
  slug: string;
  /** The story's name: the index card title and the share card title. */
  title: string;
  /** The page `<title>`: the name, then the category a searcher typed. The site template adds "| Kortix". */
  metaTitle: string;
  /** The meta description: 155 characters or fewer. */
  description: string;
  /** The index card's one line: the premise, not the pitch. */
  logline: string;
};

export const STORIES = [
  {
    slug: 'go-home',
    title: 'Tonight, go home',
    metaTitle: 'Tonight, go home: a short story about AI agents',
    description:
      'Hand it an outcome, AI agents run it 24/7. A short story about one evening at the office, lived twice.',
    logline: '11:48 p.m. One window is still lit. Then the evening runs again, differently.',
  },
  {
    slug: 'one-table',
    title: 'One table',
    metaTitle: 'One table: AI for the whole team',
    description:
      'One AI for the whole team: the same agents, skills and memory for everyone, shared sessions, and people approving what agents do. Members are free.',
    logline:
      'Everyone has their own AI, and three people write the same report. Then the walls come down, and the team sits at one table.',
  },
  {
    slug: 'someday',
    title: 'The someday list',
    metaTitle: 'The someday list: AI agents for founders and small businesses',
    description:
      'Every founder keeps a list of things they will do someday. Hand it an outcome, AI agents run it 24/7, and you decide what lands.',
    logline: 'A year-old list of ideas on the fridge. By breakfast, some of it is done.',
  },
  {
    slug: 'close-the-lid',
    title: 'Close the lid',
    metaTitle: 'Close the lid: coding agents that keep running in the cloud',
    description:
      'A managed cloud for your coding agents. Hand your coding agent the task, close the laptop, and review the change request when you arrive.',
    logline: 'A night train, 4% battery, a run half done. Close the lid. It keeps going.',
  },
  {
    slug: 'own-roof',
    title: 'Under your own roof',
    metaTitle: 'Under your own roof: open-source AI agents on your infrastructure',
    description:
      'Open-source AI agents. Run it on Kortix Cloud, in your VPC, or on your own on-prem network. Any model provider with your own keys.',
    logline: 'The keys hang on a hook by the door. At night, you lock up and keep them.',
  },
] as const satisfies readonly Story[];

export type StorySlug = (typeof STORIES)[number]['slug'];

export const storyPath = (slug: StorySlug) => `/stories/${slug}`;

/** A still from the story, 1600 × 1000, for the index card. */
export const storyPoster = (slug: StorySlug) => `/marketing/stories/${slug}-poster.webp`;

/** The share card: the symbol and the story title, 1200 × 630 (art-direction.md, OG and share cards). */
export const storyShareImage = (slug: StorySlug, title: string) => ({
  url: `/marketing/stories/${slug}-og.png`,
  width: 1200,
  height: 630,
  alt: title,
});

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

/**
 * The one legal link a story carries. A story has no site footer, so this
 * quiet link (bottom right, opposite the status line) is how a visitor, and
 * Google's landing page check, reaches the privacy policy.
 */
export const storyPrivacy = { label: 'Privacy', href: '/legal?tab=privacy' } as const;

/** The index page's own words. */
export const storiesIndex = {
  title: 'Stories',
  description:
    'Short scroll stories about work, and what changes when you hand it an outcome and AI agents run it 24/7.',
  lead: 'Short stories about work, told by scroll. Each one ends the same way: you hand it an outcome, and you decide what lands.',
} as const;
