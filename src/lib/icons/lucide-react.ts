/**
 * lucide-react → Tabler Icons shim (user PRD 2026-12-20 §9: "remove lucide
 * react svgs on ui … and replace with Tabler Icons, svg pack").
 *
 * The tsconfig/vitest alias maps the module specifier "lucide-react" to
 * THIS file, so every existing `import { X } from "lucide-react"` resolves
 * to a hand-vetted Tabler equivalent — one curated mapping for the whole
 * app, zero JSX churn, and the lucide-react package leaves the bundle
 * entirely (removed from package.json).
 *
 * Each name below was mapped by hand to its closest Tabler counterpart
 * (semantic + visual), NOT by blind name matching — where the trivial
 * `Icon<Name>` pattern does not exist in Tabler, the explicit choice is
 * documented in scripts/build-tabler-shim.py (the generator).
 *
 * The TOOL-CALL icon system (src/components/chat/tool-icons.tsx — the
 * hand-drawn SVG collection) does not use lucide at all and is untouched,
 * per the PRD's exception.
 */
import type * as React from "react";
import {
  IconActivity,
  IconAdjustments,
  IconAlertCircle,
  IconAlertTriangle,
  IconArchive,
  IconArchiveRestore,
  IconArrowDown,
  IconArrowDownBar,
  IconArrowDownRight,
  IconArrowLeft,
  IconArrowRight,
  IconArrowUp,
  IconArrowUpBar,
  IconArrowUpRight,
  IconArticle,
  IconAt,
  IconBan,
  IconBell,
  IconBlocks,
  IconBolt,
  IconBook,
  IconBox,
  IconBoxMultiple,
  IconBraces,
  IconBrain,
  IconBrandGithub,
  IconBrandLinkedin,
  IconBrandTwitter,
  IconBriefcase,
  IconBug,
  IconCalendar,
  IconCalendarClock,
  IconCalendarEvent,
  IconCamera,
  IconChartBar,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconChevronsRight,
  IconCircle,
  IconCircleCheck,
  IconCircleMinus,
  IconCircleX,
  IconClock,
  IconClock2,
  IconCloud,
  IconCloudDownload,
  IconCloudOff,
  IconCloudRain,
  IconCloudUpload,
  IconCode,
  IconConfetti,
  IconCookie,
  IconCopy,
  IconCopyPlus,
  IconCornerDownLeft,
  IconCpu,
  IconCut,
  IconDatabase,
  IconDeviceDesktop,
  IconDeviceDesktopAnalytics,
  IconDeviceFloppy,
  IconDots,
  IconDotsVertical,
  IconDownload,
  IconDroplets,
  IconEdit,
  IconExternalLink,
  IconEye,
  IconEyeOff,
  IconFeather,
  IconFile,
  IconFileCode,
  IconFileDownload,
  IconFileMinus,
  IconFileMusic,
  IconFilePlus,
  IconFileSearch,
  IconFileSpreadsheet,
  IconFileText,
  IconFileUpload,
  IconFileZip,
  IconFingerprint,
  IconFlame,
  IconFlask,
  IconFlower,
  IconFolder,
  IconFolderCog,
  IconFolderOpen,
  IconFolderPlus,
  IconFolderShare,
  IconForbid,
  IconGitMerge,
  IconGripVertical,
  IconHash,
  IconHeart,
  IconHelpCircle,
  IconHistory,
  IconHome,
  IconHourglass,
  IconInfoCircle,
  IconKey,
  IconLayoutDashboard,
  IconLayoutGrid,
  IconLayoutSidebar,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconLeaf,
  IconLifebuoy,
  IconLink,
  IconListCheck,
  IconListSearch,
  IconListTree,
  IconLoader2,
  IconLock,
  IconLogout,
  IconMaximize,
  IconMenu2,
  IconList,
  IconMessage,
  IconMessage2Question,
  IconMessageDots,
  IconMessages,
  IconMicrophone,
  IconMinimize,
  IconMinus,
  IconMoon,
  IconMusic,
  IconPackage,
  IconPalette,
  IconPaperclip,
  IconPencil,
  IconPhoto,
  IconPhotoOff,
  IconPin,
  IconPinOff,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlayerStop,
  IconPlayerTrackNext,
  IconPlug,
  IconPlugConnected,
  IconPlugOff,
  IconPlus,
  IconPointer,
  IconPower,
  IconPuzzle,
  IconQuote,
  IconRefresh,
  IconRobot,
  IconRocket,
  IconRotate,
  IconRoute,
  IconSearch,
  IconSearchOff,
  IconServer,
  IconServerOff,
  IconSettings,
  IconSettings2,
  IconSettingsCog,
  IconShare,
  IconShield,
  IconShieldCheck,
  IconShieldExclamation,
  IconShieldOff,
  IconShieldQuestion,
  IconSlash,
  IconSnowflake,
  IconSparkles,
  IconStack2,
  IconStar,
  IconStethoscope,
  IconSun,
  IconTag,
  IconTerminal,
  IconTerminal2,
  IconThumbDown,
  IconThumbUp,
  IconTool,
  IconTrash,
  IconTrendingDown,
  IconTrendingUp,
  IconTypography,
  IconUpload,
  IconUser,
  IconUserCircle,
  IconUserPlus,
  IconUsers,
  IconVariable,
  IconVideo,
  IconWallet,
  IconWebhook,
  IconWind,
  IconWorld,
  IconX,
} from "@tabler/icons-react";

/** Lucide's component type — the Tabler icons are drop-in compatible. */
export type LucideIcon = React.ComponentType<LucideProps>;
/** Lucide's prop type — full SVG attributes (aria-*, style, …) plus the
 *  size shorthand, matching what call sites pass (tool-run-timeline passes
 *  aria-label; project-identity passes style). */
export type LucideProps = React.SVGProps<SVGSVGElement> & {
  size?: number | string;
};

export const Activity = IconActivity;
export const AlertCircle = IconAlertCircle;
export const AlertTriangle = IconAlertTriangle;
export const Archive = IconArchive;
export const ArchiveRestore = IconArchiveRestore;
export const ArrowDown = IconArrowDown;
export const ArrowDownAZ = IconArrowDownBar;
export const ArrowDownRight = IconArrowDownRight;
export const ArrowDownToLine = IconArrowDownBar;
export const ArrowLeft = IconArrowLeft;
export const ArrowRight = IconArrowRight;
export const ArrowUp = IconArrowUp;
export const ArrowUpAZ = IconArrowUpBar;
export const ArrowUpRight = IconArrowUpRight;
export const AtSign = IconAt;
export const Ban = IconBan;
export const BarChart3 = IconChartBar;
export const Bell = IconBell;
export const Blocks = IconBlocks;
export const BookOpen = IconBook;
export const Bot = IconRobot;
export const Box = IconBox;
export const Boxes = IconBoxMultiple;
export const Braces = IconBraces;
export const Brain = IconBrain;
export const Briefcase = IconBriefcase;
export const Bug = IconBug;
export const Cable = IconPlugConnected;
export const Calendar = IconCalendar;
export const CalendarClock = IconCalendarClock;
export const CalendarDays = IconCalendarEvent;
export const Camera = IconCamera;
export const Check = IconCheck;
export const CheckCircle = IconCircleCheck;
export const CheckCircle2 = IconCircleCheck;
export const CheckIcon = IconCheck;
export const ChevronDown = IconChevronDown;
export const ChevronDownIcon = IconChevronDown;
export const ChevronLeft = IconChevronLeft;
export const ChevronLeftIcon = IconChevronLeft;
export const ChevronRight = IconChevronRight;
export const ChevronRightIcon = IconChevronRight;
export const ChevronUp = IconChevronUp;
export const ChevronsRight = IconChevronsRight;
export const Circle = IconCircle;
export const CircleAlert = IconAlertCircle;
export const CircleCheck = IconCircleCheck;
export const CircleIcon = IconCircle;
export const CircleX = IconCircleX;
export const Clock = IconClock;
export const Clock3 = IconClock2;
export const Cloud = IconCloud;
export const CloudDownload = IconCloudDownload;
export const CloudOff = IconCloudOff;
export const CloudRain = IconCloudRain;
export const CloudUpload = IconCloudUpload;
export const Code = IconCode;
export const Code2 = IconCode;
export const Cog = IconSettingsCog;
export const Cookie = IconCookie;
export const Copy = IconCopy;
export const CopyPlus = IconCopyPlus;
export const CornerDownLeft = IconCornerDownLeft;
export const Cpu = IconCpu;
export const Database = IconDatabase;
export const Download = IconDownload;
export const Droplets = IconDroplets;
export const EllipsisVertical = IconDotsVertical;
export const ExternalLink = IconExternalLink;
export const Eye = IconEye;
export const EyeOff = IconEyeOff;
export const FastForward = IconPlayerTrackNext;
export const Feather = IconFeather;
export const File = IconFile;
export const FileArchive = IconFileZip;
export const FileAudio = IconFileMusic;
export const FileCode = IconFileCode;
export const FileCode2 = IconFileCode;
export const FileDown = IconFileDownload;
export const FileIcon = IconFile;
export const FileImage = IconPhoto;
export const FileJson = IconBraces;
export const FileMinus = IconFileMinus;
export const FilePlus = IconFilePlus;
export const FileSearch = IconFileSearch;
export const FileSearchIcon = IconFileSearch;
export const FileSpreadsheet = IconFileSpreadsheet;
export const FileText = IconFileText;
export const FileType = IconFileText;
export const FileType2 = IconFileText;
export const FileUp = IconFileUpload;
export const FileVideo = IconVideo;
export const Fingerprint = IconFingerprint;
export const Flame = IconFlame;
export const FlaskConical = IconFlask;
export const Flower2 = IconFlower;
export const Folder = IconFolder;
export const FolderCog = IconFolderCog;
export const FolderGit2 = IconFolder;
export const FolderInput = IconFolderShare;
export const FolderOpen = IconFolderOpen;
export const FolderPlus = IconFolderPlus;
export const Github = IconBrandGithub;
export const Globe = IconWorld;
export const GitMerge = IconGitMerge;
export const GripVertical = IconGripVertical;
export const GripVerticalIcon = IconGripVertical;
export const HardDriveDownload = IconDownload;
export const Hash = IconHash;
export const Heart = IconHeart;
export const HelpCircle = IconHelpCircle;
export const History = IconHistory;
export const Home = IconHome;
export const Hourglass = IconHourglass;
export const Image = IconPhoto;
export const ImageIcon = IconPhoto;
// ImageOff — failed-thumbnail placeholder (ProxyImage in tool-results.tsx).
export const ImageOff = IconPhotoOff;
export const Info = IconInfoCircle;
export const KeyRound = IconKey;
export const Layers = IconStack2;
export const LayoutDashboard = IconLayoutDashboard;
export const LayoutGrid = IconLayoutGrid;
export const Leaf = IconLeaf;
export const LifeBuoy = IconLifebuoy;
export const Link2 = IconLink;
export const Linkedin = IconBrandLinkedin;
export const ListChecks = IconListCheck;
export const ListTodo = IconListCheck;
export const ListTree = IconListTree;
export const Loader2 = IconLoader2;
export const Lock = IconLock;
export const LogOut = IconLogout;
export const Maximize2 = IconMaximize;
export const Menu = IconMenu2;
export const MessageCircleQuestion = IconMessage2Question;
export const List = IconList;
export const MessageSquare = IconMessage;
export const MessageSquareDashed = IconMessageDots;
export const MessageSquareText = IconMessage;
export const MessagesSquare = IconMessages;
export const Mic = IconMicrophone;
export const Minimize2 = IconMinimize;
export const Minus = IconMinus;
export const MinusCircle = IconCircleMinus;
export const MinusIcon = IconMinus;
export const Monitor = IconDeviceDesktop;
export const MonitorPlay = IconDeviceDesktopAnalytics;
export const Moon = IconMoon;
export const MoreHorizontal = IconDots;
export const MoreHorizontalIcon = IconDots;
export const MoreVertical = IconDotsVertical;
export const MousePointer2 = IconPointer;
export const MoveRight = IconArrowRight;
export const Music = IconMusic;
export const Newspaper = IconArticle;
export const Package = IconPackage;
export const Palette = IconPalette;
export const PanelLeftClose = IconLayoutSidebarLeftCollapse;
export const PanelLeftIcon = IconLayoutSidebar;
export const PanelLeftOpen = IconLayoutSidebarLeftExpand;
export const Paperclip = IconPaperclip;
export const PartyPopper = IconConfetti;
export const Pause = IconPlayerPause;
export const PenLine = IconPencil;
export const PenLineIcon = IconPencil;
export const Pencil = IconEdit;
export const Pin = IconPin;
export const PinOff = IconPinOff;
export const Play = IconPlayerPlay;
export const PlayCircle = IconPlayerPlay;
export const Plug = IconPlug;
export const PlugZap = IconPlugConnected;
export const Plus = IconPlus;
export const Power = IconPower;
export const Puzzle = IconPuzzle;
export const Quote = IconQuote;
export const RefreshCw = IconRefresh;
export const Rocket = IconRocket;
export const RotateCcw = IconRotate;
export const Route = IconRoute;
export const Save = IconDeviceFloppy;
export const Scissors = IconCut;
export const ScrollText = IconFileText;
export const Search = IconSearch;
export const SearchIcon = IconSearch;
export const SearchX = IconSearchOff;
export const Server = IconServer;
export const ServerOff = IconServerOff;
export const Settings = IconSettings;
export const Settings2 = IconSettings2;
export const SettingsIcon = IconSettings;
export const Share2 = IconShare;
export const Shield = IconShield;
export const ShieldAlert = IconShieldExclamation;
export const ShieldCheck = IconShieldCheck;
export const ShieldOff = IconShieldOff;
export const ShieldQuestion = IconShieldQuestion;
export const ShieldX = IconShieldOff;
export const Slash = IconSlash;
export const Sliders = IconAdjustments;
export const Snowflake = IconSnowflake;
export const Sparkles = IconSparkles;
export const Square = IconPlayerStop;
export const SquarePen = IconEdit;
export const SquareSlash = IconForbid;
export const SquareTerminal = IconTerminal2;
export const Star = IconStar;
export const Stethoscope = IconStethoscope;
export const Sun = IconSun;
export const Tag = IconTag;
export const Terminal = IconTerminal;
export const TerminalIcon = IconTerminal;
export const TerminalSquare = IconTerminal2;
export const TextSearch = IconListSearch;
export const ThumbsDown = IconThumbDown;
export const ThumbsUp = IconThumbUp;
export const Trash2 = IconTrash;
export const TrendingDown = IconTrendingDown;
export const TrendingUp = IconTrendingUp;
export const TriangleAlert = IconAlertTriangle;
export const Twitter = IconBrandTwitter;
export const Type = IconTypography;
export const Unplug = IconPlugOff;
export const Upload = IconUpload;
export const UploadCloud = IconCloudUpload;
export const User = IconUser;
export const UserCircle = IconUserCircle;
export const UserIcon = IconUser;
export const UserPlus = IconUserPlus;
export const Users = IconUsers;
export const Variable = IconVariable;
export const Video = IconVideo;
export const Wallet = IconWallet;
export const Webhook = IconWebhook;
export const Wind = IconWind;
export const Workflow = IconRoute;
export const Wrench = IconTool;
export const X = IconX;
export const XCircle = IconCircleX;
export const Zap = IconBolt;
