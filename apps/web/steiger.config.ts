import fsd from '@feature-sliced/steiger-plugin';
import { defineConfig } from 'steiger';

// steiger-plugin 0.8.1 ships types that import @steiger/toolkit without depending on it, so its
// configs resolve to an error type; steiger's own config type (defineConfig's parameter) restores it.
const recommended = fsd.configs.recommended as unknown as Parameters<typeof defineConfig>[0];

export default defineConfig([
  ...recommended,
  {
    // One consumer today (the channel feed); UL-195, UL-243, UL-246 and others plug into the same row
    // and menu, so the slice is kept instead of being inlined into the page.
    files: ['./src/entities/message/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // The dialog opens from the message menu of the channel feed only, but the same menu row is
    // rendered in the thread view (UL-246) and later feeds — the feature stays separate from the
    // channel page rather than being copied per consumer.
    files: ['./src/features/create-task-from-message/**', './src/features/save-decision/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // The notification center widget reads it today; the live badge (UL-342), reading (UL-343)
    // and opening the source (UL-344) build on the same rows and type → view map (architecture
    // §3.2: entity `notification`, widget `notification-center`).
    files: ['./src/entities/notification/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // The decisions tab and the save-decision window use it today; the thread view (UL-378), the
    // replacement flow (UL-379) and the task card links (UL-380) join next.
    files: ['./src/entities/decision/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // The voice room (UL-443) has one consumer today, the channel header; the participant list,
    // the speaker, errors and screen sharing (UL-444..UL-448) build on the same store and room, so
    // the feature stays a slice of its own instead of moving into the channel page.
    files: ['./src/features/voice-room/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // Only the channel composer uploads today; the task card attaches files with the same slice in
    // phase 8 (UL-270), so it stays apart from the channel page.
    files: ['./src/features/upload-files/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // "Do not disturb" (UL-351) lives in the header today; the notification settings page (UL-350)
    // and the mobile menu will offer the same switch, so it stays a feature of its own.
    files: ['./src/features/dnd-switch/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // Channel notification levels (UL-348) live in the channel header today; the settings page of
    // all exceptions (UL-350) changes the same setting, so the slice stays a feature of its own.
    files: ['./src/features/channel-notification-level/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // One consumer today (the standup settings page); the standup history and day pages (UL-375)
    // and the answers (UL-373) read the same runs and settings, so the slice stays an entity.
    files: ['./src/entities/standup/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // Forwarding opens from the same message menu as create-task: the channel feed today, the
    // thread view (UL-246) and later feeds next — kept as a feature rather than copied per page.
    files: ['./src/features/forward-message/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // Reactions (UL-246/UL-247) are used by the channel feed today; the thread view and later
    // feeds render the same message row, so the picker stays a feature of its own.
    files: ['./src/features/react/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // Pin and unpin (UL-248): the menu and the panel live on the channel page today; the thread
    // view (UL-242) and live updates (UL-249) plug into the same slice.
    files: ['./src/features/pin-message/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // The board page is the kanban board's one consumer today; the board tickets that follow
    // (UL-294, UL-295, drag and drop in UL-296..UL-298) build on the same widget, as the
    // architecture's monorepo layout plans, so it stays a widget instead of moving into the page.
    files: ['./src/widgets/kanban-board/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // The board is the one consumer today; the move menu without dragging (UL-203) sends the same
    // mutation from the card, so moving stays a feature of its own.
    files: ['./src/features/move-task/**'],
    rules: { 'fsd/insignificant-slice': 'off' },
  },
  {
    // The FSD Next.js guide renames app/pages to _app/_pages so they cannot clash with Next's
    // routing folders (D-17); @feature-sliced/filesystem maps them, but this rule compares raw names.
    files: ['./src/_app/**', './src/_pages/**'],
    rules: { 'fsd/typo-in-layer-name': 'off' },
  },
]);
