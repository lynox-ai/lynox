import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The saved-workflow cards on a phone. At 390 px the action column used to take the whole
 * width (`shrink-0`, five buttons in one row) and squeeze name and description to nothing,
 * and the buttons were `opacity-0` until hover — which a touch screen does not have, so Run
 * was unreachable there.
 *
 * Source-level because a Svelte component cannot be imported in vitest here (the root config
 * has no svelte plugin). What this pins is the SHAPE of the fix, which is a stand-in for what
 * matters: the rendered page. That was checked at the pixel when this was written — 1440 px
 * (actions on hover, as before), 320/390/640/768 px with and without touch, and a 1024 px touch tablet —
 * and a layout change should be checked there again, not only here. Button heights were
 * measured the same way: 44 px on a phone and a touch tablet, 23 px with a mouse on a desktop.
 */
const source = readFileSync(
  fileURLToPath(new URL('./WorkflowLibraryView.svelte', import.meta.url)),
  'utf8',
);
const reveal = /const revealOnHover = '([^']+)';/.exec(source)?.[1];
const size = /const actionSize = '([^']+)';/.exec(source)?.[1];

describe('the workflow cards on a narrow or touch screen', () => {
  it('hides the actions only where there is room and a pointer that hovers', () => {
    expect(reveal, 'the shared class string exists').toBeDefined();
    const classes = reveal!.split(/\s+/);
    expect(classes, 'visible by default').toContain('opacity-100');
    expect(classes, 'never hidden unconditionally').not.toContain('opacity-0');
    expect(classes, 'hidden only at md and up, on a device that hovers').toContain('md:[@media(hover:hover)]:opacity-0');
    expect(classes).toContain('group-hover:opacity-100');
    expect(classes, 'keyboard focus still reveals them').toContain('focus-visible:opacity-100');
  });

  it('gives every action button the shared class, and no button its own hover-only one', () => {
    expect(source.match(/\{revealOnHover\}/g) ?? [], 'run, schedule, edit, rename, delete').toHaveLength(5);
    expect(source, 'no button left on the old hover-only classes').not.toMatch(/class="[^"]*\bopacity-0 group-hover:opacity-100/);
  });

  it('makes every card button a fingertip target except beside a mouse at md and up', () => {
    expect(size, 'the shared size string exists').toBeDefined();
    const classes = size!.split(/\s+/);
    expect(classes, '44 px by default').toContain('min-h-11');
    expect(classes, 'a font size that leaves the line height alone').toContain('text-[12px]');
    expect(classes, 'compact again only with a mouse at md and up').toEqual(expect.arrayContaining([
      'md:[@media(hover:hover)]:min-h-0', 'md:[@media(hover:hover)]:px-2', 'md:[@media(hover:hover)]:py-0.5', 'md:[@media(hover:hover)]:text-[10px]',
    ]));
    expect(source.match(/\{actionSize\}/g) ?? [], 'the nine actions (stamp review, sites review, takeover and origin confirm included) and save/cancel').toHaveLength(11);
  });

  it('makes the rename field as tall as its buttons on touch', () => {
    expect(source).toMatch(/aria-label=\{t\('workflow_library\.rename'\)\}\s*class="[^"]*\bmin-h-11 md:\[@media\(hover:hover\)\]:min-h-0\b/);
  });

  it('hides a disabled Run, Schedule or Edit with the others on a desktop at rest, and shows it dimmed on hover or card focus', () => {
    // Every card action that can be disabled (Run; Schedule and Edit since UX-053/058) and is revealed on hover.
    const disabled = [...source.matchAll(/class="([^"]*\{revealOnHover\}[^"]*disabled:cursor-not-allowed[^"]*)"/g)].map((m) => m[1]!.split(/\s+/));
    expect(disabled).toHaveLength(3);
    for (const classes of disabled) {
      expect(classes).toEqual(expect.arrayContaining([
        'disabled:opacity-50', 'md:[@media(hover:hover)]:disabled:opacity-0', 'group-hover:disabled:opacity-50',
        // A disabled button takes no focus, so the card's focus is what shows it to a keyboard user.
        'group-focus-within:disabled:opacity-50',
      ]));
    }
  });

  it('stacks the actions under the name below md, and caps them at half the row between md and lg', () => {
    const classesOf = (marker: string): string[] => {
      const m = new RegExp(`class="([^"]*${marker.replace(/[[\]]/g, '\\$&')}[^"]*)"`).exec(source);
      return m ? m[1]!.split(/\s+/) : [];
    };
    const row = classesOf('md:flex-row');
    expect(row, 'the card row stacks by default').toEqual(expect.arrayContaining(['flex', 'flex-col', 'md:flex-row']));
    const actions = classesOf('md:max-w-[50%]');
    expect(actions, 'the action row wraps and never takes more than half the row').toEqual(expect.arrayContaining(['flex-wrap', 'md:max-w-[50%]']));
    expect(actions, 'beside the name it keeps its width').toContain('md:shrink-0');
    expect(actions, 'and only there').not.toContain('shrink-0');
    expect(actions, 'from lg there is room for one row again, as before').toContain('lg:max-w-none');
  });
});
