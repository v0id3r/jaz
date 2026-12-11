import { CircleHelp, type LucideIcon } from 'lucide-react'

// An icon that explains the label beside it. The app's tooltip layer shows
// the text on hover and keyboard focus, and `data-tooltip-tap` lets a tap
// open it too: touch screens have no hover, and iOS does not focus a tapped
// button.
export function HelpHint({ text, icon: Icon = CircleHelp, size = 12 }: { text: string; icon?: LucideIcon; size?: number }) {
  return (
    <button
      type="button"
      title={text}
      aria-label={text}
      data-tooltip-tap=""
      className="-m-1.5 grid shrink-0 place-items-center rounded-full p-1.5 text-ink-3 outline-none transition-colors duration-150 hover:text-ink focus-visible:text-ink"
    >
      <Icon size={size} aria-hidden />
    </button>
  )
}
