import { colorOf } from "@/bridge/draw.js";
import { DRAW_SHAPES, type DrawShapeTool, type Tool } from "@/bridge/protocol";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { altKeyName, modShortcut } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { DRAW_COLORS, type DrawColor, type DrawSize } from "@sharedoc/shared";
import {
  ChevronUpIcon,
  CircleIcon,
  EraserIcon,
  MousePointer2Icon,
  MoveUpRightIcon,
  PencilIcon,
  PenLineIcon,
  Redo2Icon,
  ScanIcon,
  SlashIcon,
  SquareDashedMousePointerIcon,
  SquareIcon,
  Trash2Icon,
  TypeIcon,
  Undo2Icon,
  type LucideIcon,
} from "lucide-react";
import { useState, type KeyboardEvent, type ReactNode } from "react";
import { shortcutLabel, type DrawSettings } from "./annotate";
import { useToastClearance } from "./toast-clearance";

const TOOLS: { tool: Tool; label: string; icon: LucideIcon }[] = [
  { tool: "pointer", label: "Pointer", icon: MousePointer2Icon },
  { tool: "select", label: "Select an element", icon: SquareDashedMousePointerIcon },
  { tool: "region", label: "Region", icon: ScanIcon },
  { tool: "draw", label: "Draw", icon: PencilIcon },
  { tool: "erase", label: "Erase", icon: EraserIcon },
];

const SHAPES: Record<DrawShapeTool, { label: string; icon: LucideIcon }> = {
  path: { label: "Freehand", icon: PencilIcon },
  line: { label: "Line", icon: SlashIcon },
  arrow: { label: "Arrow", icon: MoveUpRightIcon },
  rect: { label: "Rectangle", icon: SquareIcon },
  ellipse: { label: "Ellipse", icon: CircleIcon },
  text: { label: "Text", icon: TypeIcon },
};

const COLOR_NAMES: Record<DrawColor, string> = {
  red: "Red",
  orange: "Orange",
  green: "Green",
  blue: "Blue",
  purple: "Purple",
  black: "Black",
};

const SIZES: { size: DrawSize; label: string; dot: number }[] = [
  { size: 1, label: "Fine", dot: 4 },
  { size: 2, label: "Medium", dot: 7 },
  { size: 3, label: "Bold", dot: 11 },
];

/** Room the options need in one row: 18 controls + separators (fine / coarse pointers). */
const WIDE_MIN = { fine: 640, coarse: 860 };

export interface SketchState {
  canUndo: boolean;
  canRedo: boolean;
  /** An unsent sketch exists (Clear has something to do). */
  any: boolean;
}

/**
 * Arrow keys / Home / End move the focus between a toolbar's controls (one tab stop per toolbar,
 * see `tabIndex` of its items).
 */
function rovingKeys(e: KeyboardEvent<HTMLElement>) {
  const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
  if (!keys.includes(e.key)) return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[data-roving]:not(:disabled)"));
  if (items.length === 0) return;
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next =
    e.key === "ArrowRight"
      ? (at + 1) % items.length
      : e.key === "ArrowLeft"
        ? (at - 1 + items.length) % items.length
        : e.key === "Home"
          ? 0
          : items.length - 1;
  e.preventDefault();
  items[next]?.focus();
}

/** A toolbar button: icon, pressed state, tooltip with the shortcut, 44 px on coarse pointers. */
/** Look of the floating bars at the bottom of the document area. */
export const BAR_CLASS =
  "pointer-events-auto flex max-w-full items-center gap-0.5 rounded-2xl border bg-background/95 p-1 shadow-lg backdrop-blur supports-backdrop-filter:bg-background/85";

export function ToolButton({
  label,
  shortcut,
  pressed,
  tabStop,
  disabled,
  onClick,
  testId,
  children,
  className,
  note,
}: {
  label: string;
  /** Extra words in the tooltip after the shortcut (e.g. "or hold Option"). */
  note?: string;
  shortcut?: string;
  pressed?: boolean;
  tabStop?: boolean;
  disabled?: boolean;
  onClick: () => void;
  testId?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-pressed={pressed}
          aria-keyshortcuts={shortcut || undefined}
          disabled={disabled}
          tabIndex={tabStop ? 0 : -1}
          data-roving=""
          data-testid={testId}
          onClick={onClick}
          className={cn(
            "inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none coarse:size-11",
            "transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40",
            "aria-pressed:bg-primary/12 aria-pressed:text-primary dark:aria-pressed:bg-primary/20",
            "[&_svg]:pointer-events-none [&_svg]:size-4 coarse:[&_svg]:size-5",
            className,
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>
        {label}
        {shortcut && <Kbd>{shortcut}</Kbd>}
        {note && <span className="text-background/70">{note}</span>}
      </TooltipContent>
    </Tooltip>
  );
}

export function Separator() {
  return <span aria-hidden className="mx-0.5 h-5 w-px shrink-0 self-center bg-border coarse:h-7" />;
}

function ColorSwatch({ color, size = 14 }: { color: DrawColor; size?: number }) {
  return (
    <span
      aria-hidden
      className="block shrink-0 rounded-full ring-1 ring-black/15 dark:ring-white/25"
      style={{ width: size, height: size, background: colorOf(color) }}
    />
  );
}

function ShapeButtons({
  shape,
  tabStops,
  onShape,
}: {
  shape: DrawShapeTool;
  tabStops: boolean;
  onShape: (s: DrawShapeTool) => void;
}) {
  return DRAW_SHAPES.map((s) => {
    const { label, icon: Icon } = SHAPES[s];
    return (
      <ToolButton
        key={s}
        label={label}
        shortcut={shortcutLabel({ shape: s })}
        pressed={shape === s}
        tabStop={tabStops && shape === s}
        testId={`shape-${s}`}
        onClick={() => onShape(s)}
      >
        <Icon />
      </ToolButton>
    );
  });
}

function ColorButtons({ color, onColor }: { color: DrawColor; onColor: (c: DrawColor) => void }) {
  return DRAW_COLORS.map((c) => (
    <ToolButton
      key={c}
      label={COLOR_NAMES[c]}
      pressed={color === c}
      testId={`color-${c}`}
      onClick={() => onColor(c)}
      className="aria-pressed:bg-muted dark:aria-pressed:bg-muted"
    >
      <span
        className={cn(
          "flex size-5 items-center justify-center rounded-full",
          color === c && "ring-2 ring-foreground/70 ring-offset-1 ring-offset-background",
        )}
      >
        <ColorSwatch color={c} />
      </span>
    </ToolButton>
  ));
}

function SizeButtons({ size, onSize }: { size: DrawSize; onSize: (s: DrawSize) => void }) {
  return SIZES.map((s) => (
    <ToolButton
      key={s.size}
      label={`${s.label} stroke`}
      pressed={size === s.size}
      testId={`size-${s.size}`}
      onClick={() => onSize(s.size)}
    >
      <span aria-hidden className="block rounded-full bg-current" style={{ width: s.dot, height: s.dot }} />
    </ToolButton>
  ));
}

function ShapeIcon({ shape }: { shape: DrawShapeTool }) {
  const Icon = SHAPES[shape].icon;
  return <Icon />;
}

/** A popover trigger in the narrow options bar (shapes, or colour + size). */
function OptionsPopover({
  label,
  testId,
  tabStop,
  trigger,
  children,
}: {
  label: string;
  testId: string;
  tabStop?: boolean;
  trigger: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          tabIndex={tabStop ? 0 : -1}
          data-roving=""
          data-testid={testId}
          className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-1.5 text-foreground outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 aria-expanded:bg-muted coarse:h-11 coarse:px-2.5 [&_svg]:size-4 coarse:[&_svg]:size-5"
        >
          {trigger}
          <ChevronUpIcon className="size-3! text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        sideOffset={10}
        collisionPadding={8}
        className="w-auto max-w-[calc(100vw-16px)] p-1"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div
          role="toolbar"
          aria-label={label}
          className="flex flex-wrap justify-center gap-0.5"
          onKeyDown={rovingKeys}
          // a choice closes the popover (the trigger shows it)
          onClick={(e) => {
            if ((e.target as Element).closest("button")) setOpen(false);
          }}
        >
          {children}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The annotate toolbar, floating at the bottom centre of the document area: the tools, and while
 * Draw (or Erase) is active the drawing options below it. Excalidraw-like; never wider than the
 * area (the options collapse into popovers when a row would not fit).
 */
export function AnnotateToolbar({
  tool,
  settings,
  sketch,
  coarse,
  offerPenSetting,
  penActive,
  onPenActive,
  onTool,
  onSettings,
  onCommand,
  areaWidth,
  rootRef,
  extra,
  hidden = false,
}: {
  /** Auto-hidden right now (fullscreen): toasts need not keep clear of it. */
  hidden?: boolean;
  /** Width of the document area (the options collapse into popovers when a row would not fit). */
  areaWidth: number;
  rootRef: (el: HTMLDivElement | null) => void;
  /** More controls at the end of the tools row (after a separator), e.g. "Exit fullscreen". */
  extra?: ReactNode;
  tool: Tool;
  settings: DrawSettings;
  sketch: SketchState;
  coarse: boolean;
  offerPenSetting: boolean;
  /** "Pen draws, fingers scroll" is in effect: the setting is on and a pen has touched the page. */
  penActive: boolean;
  onPenActive: (on: boolean) => void;
  onTool: (t: Tool) => void;
  onSettings: (patch: Partial<DrawSettings>) => void;
  onCommand: (cmd: "undo" | "redo" | "clear") => void;
}) {
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  useToastClearance(hidden ? null : rootEl);
  const wide = areaWidth >= (coarse ? WIDE_MIN.coarse : WIDE_MIN.fine);
  const drawing = tool === "draw";
  const showOptions = drawing || tool === "erase";
  /**
   * The options row's tab stop: its first enabled control (in Draw the chosen shape, or the shape
   * menu, comes first and is always enabled; in Erase the first of undo / redo / clear that works).
   */
  const historyTabStop = drawing
    ? null
    : sketch.canUndo
      ? "undo"
      : sketch.canRedo
        ? "redo"
        : sketch.any
          ? "clear"
          : null;
  const hint =
    tool === "select"
      ? `${coarse ? "Tap" : "Click"} an element to comment on it`
      : tool === "region"
        ? "Drag over the page to mark an area"
        : tool === "erase"
          ? "Drag over your sketch to erase"
          : null;

  return (
    <div
      ref={(el) => {
        rootRef(el);
        setRootEl(el);
      }}
      data-annotate-toolbar=""
      className="flex w-full flex-col items-center gap-2"
    >
      {hint && (
        <div
          className="animate-pop rounded-full bg-foreground px-3 py-1.5 text-xs font-medium text-background shadow-lg"
          data-testid="tool-hint"
        >
          {hint}
          {!coarse && " · Esc to cancel"}
        </div>
      )}
      <div
        role="toolbar"
        aria-label="Annotate"
        data-testid="annotate-toolbar"
        onKeyDown={rovingKeys}
        className={BAR_CLASS}
      >
        {TOOLS.map(({ tool: t, label, icon: Icon }) => (
          <ToolButton
            key={t}
            label={label}
            shortcut={shortcutLabel({ tool: t })}
            pressed={tool === t}
            tabStop={tool === t}
            testId={`tool-${t}`}
            note={t === "select" ? `or hold ${altKeyName}` : undefined}
            onClick={() => onTool(t)}
          >
            <Icon />
          </ToolButton>
        ))}
        {offerPenSetting && (
          <>
            <Separator />
            <ToolButton
              label="Pen draws, fingers scroll"
              pressed={penActive}
              testId="pen-draws"
              onClick={() => onPenActive(!penActive)}
            >
              <PenLineIcon />
            </ToolButton>
          </>
        )}
        {extra && (
          <>
            <Separator />
            {extra}
          </>
        )}
      </div>
      {showOptions && (
        <div
          role="toolbar"
          aria-label="Drawing options"
          data-testid="draw-options"
          onKeyDown={rovingKeys}
          className="pointer-events-auto flex max-w-full animate-pop items-center gap-0.5 overflow-x-auto rounded-xl border bg-background/95 p-1 shadow-lg backdrop-blur supports-backdrop-filter:bg-background/85"
        >
          {drawing &&
            (wide ? (
              <>
                <ShapeButtons shape={settings.shape} tabStops onShape={(shape) => onSettings({ shape })} />
                <Separator />
                <ColorButtons color={settings.color} onColor={(color) => onSettings({ color })} />
                <Separator />
                <SizeButtons size={settings.size} onSize={(size) => onSettings({ size })} />
              </>
            ) : (
              <>
                <OptionsPopover
                  label="Shape"
                  testId="shape-menu"
                  tabStop
                  trigger={<ShapeIcon shape={settings.shape} />}
                >
                  <ShapeButtons shape={settings.shape} tabStops onShape={(shape) => onSettings({ shape })} />
                </OptionsPopover>
                <OptionsPopover
                  label="Colour and stroke"
                  testId="style-menu"
                  trigger={<ColorSwatch color={settings.color} size={coarse ? 20 : 16} />}
                >
                  <div className="flex flex-col items-center gap-0.5">
                    <div className="flex flex-wrap justify-center gap-0.5">
                      <ColorButtons color={settings.color} onColor={(color) => onSettings({ color })} />
                    </div>
                    <div className="flex gap-0.5">
                      <SizeButtons size={settings.size} onSize={(size) => onSettings({ size })} />
                    </div>
                  </div>
                </OptionsPopover>
              </>
            ))}
          {drawing && <Separator />}
          <ToolButton
            label="Undo"
            shortcut={coarse ? undefined : modShortcut("Z")}
            disabled={!sketch.canUndo}
            tabStop={historyTabStop === "undo"}
            testId="draw-undo"
            onClick={() => onCommand("undo")}
          >
            <Undo2Icon />
          </ToolButton>
          <ToolButton
            label="Redo"
            shortcut={coarse ? undefined : modShortcut("Z", true)}
            disabled={!sketch.canRedo}
            tabStop={historyTabStop === "redo"}
            testId="draw-redo"
            onClick={() => onCommand("redo")}
          >
            <Redo2Icon />
          </ToolButton>
          <ToolButton
            label="Clear sketch"
            disabled={!sketch.any}
            tabStop={historyTabStop === "clear"}
            testId="draw-clear"
            onClick={() => onCommand("clear")}
          >
            <Trash2Icon />
          </ToolButton>
        </div>
      )}
    </div>
  );
}
