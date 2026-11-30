'use client';

import { createContext } from 'react';

/**
 * True over a turn's steps (`TurnToolBlocks`). Each run of steps keeps its own closed line,
 * worded as what it did ("Ran 9 commands, read 2 files"), so a turn reads like the agent's
 * narration with one line of work between sentences, the way Claude.ai draws it (KRTX-5238).
 */
export const WorkFoldContext = createContext(false);
