# Accessibility

What a keyboard, a screen reader and weak sight need from this app, and what broke once. From the audit of
2026-12-26 (15 faults, WCAG 2.2 AA). `npm run e2e:keyboard` holds each of them.

## The seek bar: `hooks/useSeekBar.ts`

Every player draws its own bar and lays the hook's transparent `<input type="range" class="sk-seek">` over it. Before,
three of the four bars were a `<div onClick>`: no keyboard could seek.

- **Every path ends in the player's own `seek()`**, the one that marks a jump as manual. A jump that is not marked
  crosses a value time split, and that is a payment. Never set `audio.currentTime` from a control.
- **The media elements in `AudioContext` are off screen but have native `controls`,** so they have `aria-hidden` and
  `tabIndex={-1}`. Without them Tab found a second, hidden scrubber, and a seek there is not marked as manual.
- **One key press ends one song at most.** A seek to the end ends the song, and that can auto boost. The slider keeps the
  focus when the next song starts, so a key held down paid for song after song until the hook looked at `repeat`.
- The focus ring has the text color of what lies around the slider: give that a light one on a dark bar.
- The pointer is ours, not the range's, and a mouse click does not focus the slider. With the focus on it, Space and the
  arrows would no longer pause and skip for a person who only clicked the bar.
- The spoken time holds still while the slider has the focus. A screen reader would read out every second.

## Keys on a focused control: `hooks/useKeyboardShortcuts.ts`

Space pauses and the arrows skip only when no control has the focus. The page once took Space from every focused button.
A button that a mouse click left in focus does not count: a person with a mouse keeps the shortcuts.

## One live region: `components/PlayerAnnouncer.tsx`

A new song is said once, when it starts to play, and each toast is said too: that is how a playback error shows. Three are
mounted (page, full player, `/radio`) and only one speaks. Do not add a second `aria-live` for the player. The time is
never in it.

## A block that is clicked: `components/StretchedButton.tsx`

A row, a cover or a header with an `onClick` gets this named button over it, beside its other controls and not around
them (a button in a `role="button"` is not reachable for a screen reader). The click bubbles to the block, so there is
one handler.

- A control that shows on hover also shows on focus: `focus-within:opacity-100` on the overlay.
- The name of a play button has the title in it. Its current track has `aria-current="true"`, on the button and not on the
  row as well, and `CurrentTrackMark` for the eye: a lighter shade alone is no mark (1.4.1).

## Pop-ups

`hooks/useDialogFocus.ts`, as `mobile-layout` says. No `autoFocus` in such a pop-up: it runs before the hook, which then
gives the focus back to a field that is gone. Pass `initialFocusRef`.

## Zoom, fields and colors

- **No `maximumScale` in a `viewport` export.** It was there because an iPhone zooms into a field with text below 16px.
  `globals.css` gives fields 16px on touch screens for that reason.
- **Text on teal is `text-gray-900`** (white was 1.93:1), also in the hover and the selected look.
- A field needs a border of 3:1 to its background: `border-gray-400` on the dark pages.
- **A new page puts no text on the bare wallpaper.** It lays a quiet layer over it first, as /downloads and /library do
  (`text-white bg-neutral-950/85`). /library had none, and its titles had no color of their own: dark text on a dark
  picture. The test counts with white as the picture, the worst there could be.
- **No new control floats over a page.** It always hides something. Only the user menu and the way back to the top do;
  Share is in the menu and in the headers (`mobile-layout`, "Share does not float").
- A name set by hand contains the words on the control (2.5.3), so a person who speaks to the phone hits it.
- **A control that must always be there stands outside the part that scrolls** (2026-12-27). On a computer the album page's
  Share stood last in the scrolling text of its card: in a window of 1280 by 800 with the player bar the footer's edge cut
  it, and at 1024 by 768 nothing of it was left. It is in the footer now, in one line with Boost and Support from 1024 up (a
  second line takes the artist's name out of the text above). `RadioPlayer` does not scroll at all: its label was a layer on
  the cover, and a fixed cover pushed the buttons under the player bar. The label is a row, only the cover gives way, and
  the page adds `--sk-player-reserve` itself, because it is `fixed`. In a window up to 500px high (a phone on its side) the
  cover goes. `npm run e2e:keyboard`, lanes `share` and `radio`,
  presses and measures both in several windows.

## What a script cannot judge

What VoiceOver and TalkBack say aloud, a double tap on the slider with VoiceOver, and the zoom of a real iPhone.
