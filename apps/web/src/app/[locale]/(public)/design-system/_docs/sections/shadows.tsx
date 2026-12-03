'use client';

import { DocPage, DocSection, Example, TokenLabel } from '../doc';

/**
 * Elevation (kit `effects.md`, D55). Three steps of stacked smooth shadows:
 * `shadow-xs`, `shadow-sm`, `shadow-md`. In page flow a surface takes a border
 * and no shadow. A floating one takes the same hairline border plus a shadow:
 * in dark mode a drop shadow is invisible on black, so the border draws the
 * edge. `shadow-lg`, `shadow-xl` and `shadow-2xl` emit nothing.
 */
const STEPS = [
  { size: 'xs', use: 'Dropdowns, selects, popovers, hover cards; chips, slider thumbs' },
  { size: 'sm', use: 'Sticky bars' },
  { size: 'md', use: 'Modals, sheets, the command palette' },
] as const;

// Literal class names: Tailwind reads them from source.
const SHADOW = { xs: 'shadow-xs', sm: 'shadow-sm', md: 'shadow-md' } as const;

function Tile({ cls, name, value, use }: { cls: string; name: string; value: string; use: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className={`bg-popover h-24 w-full rounded-lg border ${cls}`} />
      <div className="flex min-w-0 flex-col gap-1">
        <TokenLabel name={name} value={value} />
        <span className="text-muted-foreground text-xs text-pretty">{use}</span>
      </div>
    </div>
  );
}

export default function ShadowsPage() {
  return (
    <DocPage
      title="Shadows"
      lead="Elevation means one thing: this floats above the page. Anything in page flow is flat and draws a hairline border. A floating surface keeps that border and adds one of three smooth stacked shadows."
    >
      <DocSection
        title="Border + shadow"
        description="For anything that floats: menus, selects, popovers, dialogs, sheets. The border draws the edge in dark mode, where a drop shadow is invisible on black."
      >
        <Example
          previewClassName="bg-muted grid grid-cols-1 gap-8 p-8 sm:grid-cols-3"
          code={STEPS.map((s) => `<div className="bg-popover rounded-lg border ${SHADOW[s.size]}" />`).join('\n')}
        >
          {STEPS.map((s) => (
            <Tile key={s.size} cls={SHADOW[s.size]} name={SHADOW[s.size]} value="border + stacked shadow" use={s.use} />
          ))}
        </Example>
      </DocSection>

      <DocSection
        title="In flow and floating"
        description="The same panel twice. On the page it is flat with a border. Over the page it keeps the border and adds shadow-xs."
      >
        <Example
          previewClassName="bg-muted grid grid-cols-1 gap-6 p-6 sm:grid-cols-2"
          code={`<div className="bg-background border-border rounded-md border p-4 text-sm">In page flow</div>
<div className="bg-popover rounded-lg border shadow-xs p-4 text-sm">Floating</div>`}
        >
          <div className="bg-background border-border rounded-md border p-4 text-sm">In page flow</div>
          <div className="bg-popover rounded-lg border p-4 text-sm shadow-xs">Floating</div>
        </Example>
      </DocSection>
    </DocPage>
  );
}
