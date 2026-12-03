import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import logoUrl from "./assets/logo.png";
import { db } from "./firebase";
import {
  collection,
  doc,
  addDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  orderBy,
  serverTimestamp,
  setDoc,
  getDocs,
  where
} from "firebase/firestore";

type Role = "admin" | "member";
type Page = "overview" | "payments" | "members" | "reports" | "logs" | "settings";
type AuthView = "login" | "register";

type Player = {
  id: string;
  name: string;
  color: string;
};

// ---- NEW: Dungeon Difficulty System ----
// A Tier is a price-slot within a difficulty, e.g. "1-3 (฿200)" or "4-5 (฿300)"
type DungeonTier = {
  label: string;   // e.g. "1-3", "4-5", "1-5", "เต็มรอบ"
  price: number;   // price for this tier in THB
};

// A Difficulty = one mode within a dungeon, e.g. "Nightmare" or "Hell", with its own tiers
type DungeonDifficulty = {
  name: string;       // e.g. "Nightmare", "Hell", "Infinite", "ระดับเดียว"
  tiers: DungeonTier[];
};

// A DungeonTemplate = one dungeon with multiple difficulties
type DungeonTemplate = {
  id: string;         // unique id
  name: string;       // e.g. "Apo", "Maya95"
  difficulties: DungeonDifficulty[];
};

// Segment for runs where different players carried different tiers
type RunSegment = {
  tierLabel: string;   // e.g. "1-3", "4-5"
  price: number;       // e.g. 200, 300
  players: string[];   // player IDs who played this tier
};

// Legacy flat preset kept for backward compat display only
type DungeonPreset = {
  name: string;
  price: number;
};

type PaymentRow = {
  id: string;
  date: string;
  time: string;
  dungeon: string;        // e.g. "Apo"
  difficulty: string;     // e.g. "Nightmare"
  tier: string;           // e.g. "1-3" or "1-3 + 4-5"
  ctm: string;
  price: number;
  detail: string;
  sale: number;
  players: string[];      // all players involved
  segments?: RunSegment[]; // if split across tiers with different players
  splitCarry?: boolean;   // true = different players per tier
  commissionTo: string;
  slip?: string;
  createdAt?: any;
};

type LogItem = {
  id: string;
  time: string;
  user: string;
  action: string;
  target: string;
  type: string;
};

type CycleCutoff = {
  id: string;
  cutoffAt: string;
  cutoffTimestamp: number;
  cutoffBy: string;
  note?: string;
  totalSale: number;
  totalWage: number;
  totalCom: number;
  totalRuns: number;
  playerCount: number;
};

// ---- Default Dungeon Templates ----
const DEFAULT_DUNGEON_TEMPLATES: DungeonTemplate[] = [
  {
    id: "apo",
    name: "Apo",
    difficulties: [
      {
        name: "Nightmare",
        tiers: [
          { label: "1", price: 0 },
          { label: "2", price: 0 },
          { label: "3", price: 0 },
          { label: "4", price: 0 },
          { label: "5", price: 0 },
          { label: "เหมา 1-5", price: 0 },
        ],
      },
      {
        name: "Hard",
        tiers: [
          { label: "1", price: 0 },
          { label: "2", price: 0 },
          { label: "3", price: 0 },
          { label: "4", price: 0 },
          { label: "5", price: 0 },
        ],
      },
      {
        name: "Hell",
        tiers: [
          { label: "1", price: 0 },
          { label: "2", price: 0 },
          { label: "3", price: 0 },
          { label: "4", price: 0 },
          { label: "5", price: 0 },
          { label: "เหมา 1-5", price: 0 },
        ],
      },
    ],
  },
  {
    id: "maya95",
    name: "Maya95",
    difficulties: [
      {
        name: "ระดับเดียว",
        tiers: [{ label: "เต็มรอบ", price: 0 }],
      },
    ],
  },
];

function genId() {
  return Math.random().toString(36).slice(2, 10);
}

// Format money with exact decimals (e.g. 67.5, 67.25, 300) without rounding away fractions!
function formatMoney(amount: number | null | undefined): string {
  if (amount === undefined || amount === null || isNaN(amount)) return "0";
  const rounded = Math.round(amount * 100) / 100;
  return rounded.toLocaleString("th-TH", {
    minimumFractionDigits: rounded % 1 === 0 ? 0 : (rounded * 10) % 1 === 0 ? 1 : 2,
    maximumFractionDigits: 2,
  });
}

// Robust player matching for commission and wage attribution
function isPlayerMatch(player: Player, identifier: string): boolean {
  if (!identifier || !player) return false;
  const clean = (s: string) =>
    s.toLowerCase()
      .replace(/^k\./i, "")
      .replace(/[\s\-_.]/g, "")
      .trim();

  const idClean = clean(identifier);
  const pNameClean = clean(player.name);
  const pIdClean = clean(player.id);

  if (pIdClean === idClean || pNameClean === idClean) return true;
  if (player.id.toLowerCase() === identifier.toLowerCase() || player.name.toLowerCase() === identifier.toLowerCase()) return true;

  // Fuzzy match for common typo variations (e.g. sprtte vs sprite)
  const normPhonetic = (s: string) => s.replace(/[ie]/g, "").replace(/t+/g, "t");
  if (normPhonetic(pNameClean) === normPhonetic(idClean)) return true;

  return false;
}

// Helper: parse "DD/MM/YYYY" (BE/CE) or "DD-MMM" date strings into a comparable Date
function parseRowDate(dateStr: string): Date | null {
  if (!dateStr) return null;
  const str = dateStr.trim();

  // 1. Try "DD/MM/YY" or "DD/MM/YYYY" e.g. "27/11/2569" or "27/11/2026"
  const m2 = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m2) {
    let yr = m2[3].length === 2 ? 2000 + Number(m2[3]) : Number(m2[3]);
    if (yr > 2400) {
      yr -= 543; // Thai Buddhist Era to CE
    }
    return new Date(yr, Number(m2[2]) - 1, Number(m2[1]));
  }

  // 2. Try "DD-MMM" e.g. "23-Nov"
  const m1 = str.match(/^(\d{1,2})-([A-Za-z]{3})(?:-(\d{2,4}))?/);
  if (m1) {
    const months: Record<string, number> = { Jan:0,Feb:1,Mar:2,Apr:3,May:4,Jun:5,Jul:6,Aug:7,Sep:8,Oct:9,Nov:10,Dec:11 };
    const mon = months[m1[2]];
    if (mon !== undefined) {
      const yr = m1[3] ? (m1[3].length === 2 ? 2000 + Number(m1[3]) : Number(m1[3])) : new Date().getFullYear();
      return new Date(yr, mon, Number(m1[1]));
    }
  }

  // 3. Try "YYYY-MM-DD"
  const mIso = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (mIso) {
    return new Date(Number(mIso[1]), Number(mIso[2]) - 1, Number(mIso[3]));
  }

  return null;
}

function parseInputDate(ymd: string): Date | null {
  if (!ymd) return null;
  const parts = ymd.split("-");
  if (parts.length !== 3) return null;
  const yr = Number(parts[0]);
  const mo = Number(parts[1]) - 1;
  const dy = Number(parts[2]);
  if (isNaN(yr) || isNaN(mo) || isNaN(dy)) return null;
  return new Date(yr, mo, dy);
}

function getLocalYmd(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatThaiDateFromYmd(ymd: string): string {
  const d = parseInputDate(ymd);
  if (!d) return ymd;
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yyyy = d.getFullYear() + 543;
  return `${dd}/${mm}/${yyyy}`;
}

function getRowTimestamp(row: PaymentRow): number {
  if (row.createdAt) {
    if (typeof row.createdAt.toDate === "function") {
      return row.createdAt.toDate().getTime();
    }
    if (row.createdAt.seconds) {
      return row.createdAt.seconds * 1000;
    }
    const t = new Date(row.createdAt).getTime();
    if (!isNaN(t)) return t;
  }
  const d = parseRowDate(row.date);
  if (d) {
    if (row.time && /^\d{1,2}:\d{2}/.test(row.time)) {
      const [hh, mm] = row.time.split(":").map(Number);
      d.setHours(hh || 0, mm || 0, 0, 0);
    }
    return d.getTime();
  }
  return 0;
}

function getRowComparableDate(row: PaymentRow): Date | null {
  const parsed = parseRowDate(row.date);
  if (parsed) return parsed;
  const ts = getRowTimestamp(row);
  if (ts > 0) {
    const dt = new Date(ts);
    return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
  }
  return null;
}

// Auto-expand a tier whose label is a floor range (e.g. "1-5", "เหมา 1-5") into individual floor tiers.
// If allDiffTiers is provided and contains individual definitions for those floors (e.g. floors 1-4 = 200, 5 = 300),
// it preserves their exact price proportion!
function expandTiersForSplit(tiers: DungeonTier[], allDiffTiers?: DungeonTier[]): DungeonTier[] {
  const result: DungeonTier[] = [];
  for (const tier of tiers) {
    const match = tier.label.match(/(\d+)\s*-\s*(\d+)/);
    if (match) {
      const start = parseInt(match[1], 10);
      const end = parseInt(match[2], 10);
      if (end > start && end - start < 30) {
        const count = end - start + 1;
        const matchingFloors = allDiffTiers
          ? Array.from({ length: count }, (_, i) => String(start + i)).map((lbl) =>
              allDiffTiers.find((t) => t.label === lbl)
            )
          : [];
        const hasAllDefined = matchingFloors.length > 0 && matchingFloors.every((f) => f !== undefined);

        if (hasAllDefined) {
          const sumExisting = matchingFloors.reduce((s, f) => s + (f?.price || 0), 0);
          const ratio = sumExisting > 0 && tier.price > 0 ? tier.price / sumExisting : 1;
          for (const f of matchingFloors) {
            if (f) {
              result.push({
                label: f.label,
                price: Math.round(f.price * ratio),
              });
            }
          }
          continue;
        }

        const basePrice = Math.floor(tier.price / count);
        const remainder = tier.price - basePrice * count;
        for (let i = 0; i < count; i++) {
          result.push({
            label: String(start + i),
            price: basePrice + (i === count - 1 ? remainder : 0),
          });
        }
        continue;
      }
    }
    result.push(tier);
  }
  return result;
}

// Parse saved tier label (e.g. "เหมา (ชั้น 1-5)", "ชั้น 1-5", "ชั้น 1, ชั้น 2") back to matching DungeonTier[]
function matchTiersFromTierStr(tierStr: string, allTiers: DungeonTier[]): DungeonTier[] {
  if (!tierStr || !allTiers || allTiers.length === 0) return [];

  // 1. Direct label match
  const exact = allTiers.filter((t) => tierStr.trim() === t.label.trim());
  if (exact.length > 0) return exact;

  // 2. Check for floor range in tierStr, e.g. "1-5", "เหมา (ชั้น 1-5)"
  const rangeMatch = tierStr.match(/(\d+)\s*-\s*(\d+)/);
  if (rangeMatch) {
    const start = parseInt(rangeMatch[1], 10);
    const end = parseInt(rangeMatch[2], 10);
    if (!isNaN(start) && !isNaN(end) && end >= start) {
      const inRange = allTiers.filter((t) => {
        const num = parseInt(t.label.replace(/\D/g, ""), 10);
        return !isNaN(num) && num >= start && num <= end;
      });
      if (inRange.length > 0) return inRange;
    }
  }

  // 3. Match individual tiers by number or label (e.g. "ชั้น 1, ชั้น 5")
  const individualMatches = allTiers.filter((t) => {
    const cleanLabel = t.label.replace(/^ชั้น\s*/i, "").trim();
    const regex = new RegExp(`(^|[^\\d])${cleanLabel.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}([^\\d]|$)`);
    return regex.test(tierStr) || tierStr.includes(t.label);
  });
  if (individualMatches.length > 0) return individualMatches;

  return allTiers.length > 0 ? [allTiers[0]] : [];
}

function isPlayerInList(players: string[], playerId: string, memberList?: Player[]): boolean {
  if (players.includes(playerId)) return true;
  if (!memberList) return false;
  const pObj = memberList.find((m) => m.id === playerId || isPlayerMatch(m, playerId));
  if (!pObj) return false;
  return players.some((x) => x === pObj.id || isPlayerMatch(pObj, x));
}

function isRowActuallySplit(row: PaymentRow): boolean {
  if (row.splitCarry === true) return true;
  if (row.splitCarry === false) return false;
  // Fallback for legacy rows that lack the splitCarry boolean:
  if (row.segments && row.segments.length > 1) {
    const firstPlayers = (row.segments[0].players || []).slice().sort().join(",");
    for (let i = 1; i < row.segments.length; i++) {
      const segPlayers = (row.segments[i].players || []).slice().sort().join(",");
      if (segPlayers !== firstPlayers) {
        return true;
      }
    }
  }
  return false;
}

// Calculate the precise wage for a specific player in a given run
// Supports proportional discount scaling: if customer pays less than base tiers sum,
// each tier is discounted by that exact percentage before calculating per-player wages!
function getPlayerWageForRun(
  row: PaymentRow,
  playerId: string,
  commissionRate: number,
  defaultCarryCount: number,
  memberList?: Player[]
): number {
  const comMult = 1 - commissionRate / 100;
  if (isRowActuallySplit(row) && row.segments && row.segments.length > 0) {
    const baseSum = row.segments.reduce((sum, seg) => sum + (Number(seg.price) || 0), 0);
    // If sale amount is lower than baseSum (discount), scale each tier proportionally!
    const scale = (baseSum > 0 && row.sale > 0) ? (row.sale / baseSum) : 1;

    let wage = 0;
    for (const seg of row.segments) {
      if (isPlayerInList(seg.players, playerId, memberList)) {
        const count = seg.players.length || 1;
        const effectiveTierPrice = (Number(seg.price) || 0) * scale;
        wage += (effectiveTierPrice * comMult) / count;
      }
    }
    return wage;
  }
  if (isPlayerInList(row.players, playerId, memberList)) {
    const count = row.players.length || defaultCarryCount;
    return (row.sale * comMult) / count;
  }
  return 0;
}

function getNowDateStr(): string {
  const now = new Date();
  const d = String(now.getDate()).padStart(2, "0");
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const y = now.getFullYear() + 543;
  return `${d}/${m}/${y}`;
}

function getNowTimeStr(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
}

const DEFAULT_PLAYERS: Player[] = [
  { id: "p1", name: "K.Top", color: "#6557D9" },
  { id: "p2", name: "K.Jamepii", color: "#D65C8D" },
  { id: "p3", name: "K.Joss", color: "#2D8C79" },
  { id: "p4", name: "K.Sprtte", color: "#D0783B" },
  { id: "p5", name: "K.Yugi", color: "#4274B8" },
  { id: "p6", name: "K.Tiew", color: "#7B5CAD" },
  { id: "p7", name: "K.Ohm", color: "#2E8294" },
  { id: "p8", name: "K.Book", color: "#9A6650" },
  { id: "p9", name: "K.Non", color: "#E05D5D" },
  { id: "p10", name: "K.Nut", color: "#4F98CA" },
  { id: "p11", name: "K.Bank", color: "#50B97A" },
];

const DEFAULT_DUNGEONS: DungeonPreset[] = [
  { name: "Apo NM 1-5", price: 600 },
  { name: "Apo NM 3-5", price: 500 },
  { name: "Maya 2", price: 300 },
  { name: "Apo NM 5", price: 200 },
  { name: "The Sunken Temple", price: 12500 },
  { name: "Crimson Citadel", price: 9800 },
  { name: "Frostspire Keep", price: 15000 },
  { name: "Shadow Vault", price: 11400 },
];

const PLAYER_COLORS = [
  "#6557D9", "#D65C8D", "#2D8C79", "#D0783B", "#4274B8",
  "#7B5CAD", "#2E8294", "#9A6650", "#E05D5D", "#4F98CA",
  "#50B97A", "#F2994A", "#9B51E0", "#27AE60", "#2F80ED"
];

function Icon({ children, size = 18 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

const icons = {
  grid: <Icon><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></Icon>,
  table: <Icon><path d="M4 5h16v14H4zM4 10h16M9 5v14" /></Icon>,
  users: <Icon><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM16 3.1a4 4 0 0 1 0 7.8M22 21v-2a4 4 0 0 0-3-3.87" /></Icon>,
  chart: <Icon><path d="M4 19V9M10 19V5M16 19v-7M22 19H2" /></Icon>,
  settings: <Icon><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21h-4v-.08A1.7 1.7 0 0 0 9 19.37a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.63 15 1.7 1.7 0 0 0 3.08 14H3v-4h.08A1.7 1.7 0 0 0 4.63 9a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.63h.01A1.7 1.7 0 0 0 10 3.08V3h4v.08A1.7 1.7 0 0 0 15 4.63a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.37 9c.14.6.7 1.01 1.55 1.01H21v4h-.08c-.85 0-1.41.4-1.52.99Z" /></Icon>,
  calendar: <Icon size={17}><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 10h18" /></Icon>,
  plus: <Icon size={16}><path d="M12 5v14M5 12h14" /></Icon>,
  filter: <Icon size={16}><path d="M4 6h16M7 12h10M10 18h4" /></Icon>,
  logout: <Icon><path d="M10 17l5-5-5-5M15 12H3M14 3h5a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-5" /></Icon>,
  coin: <Icon size={21}><circle cx="12" cy="12" r="9" /><path d="M15.5 8.5c-.7-.6-1.7-1-3-1-1.6 0-2.8.8-2.8 2s1 1.8 2.8 2.2c1.8.4 2.8 1 2.8 2.3s-1.2 2.2-2.9 2.2c-1.2 0-2.4-.5-3.2-1.2M12.5 5.5v13" /></Icon>,
  chevron: <Icon size={15}><path d="m9 18 6-6-6-6" /></Icon>,
  history: <Icon><path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2" /></Icon>,
  search: <Icon size={16}><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></Icon>,
  download: <Icon size={16}><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14" /></Icon>,
  trash: <Icon size={15}><path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></Icon>,
  image: <Icon size={16}><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="m21 15-5-5L5 21" /></Icon>,
  menu: <Icon size={20}><path d="M4 6h16M4 12h16M4 18h16" /></Icon>,
  x: <Icon size={18}><path d="M18 6 6 18M6 6l12 12" /></Icon>,
  user: <Icon size={16}><circle cx="12" cy="8" r="4" /><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7" /></Icon>,
  lock: <Icon size={16}><rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></Icon>,
  info: <Icon size={16}><circle cx="12" cy="12" r="9" /><path d="M12 16v-4M12 8h.01" /></Icon>,
  refresh: <Icon size={16}><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" /><path d="M16 21h5v-5" /></Icon>,
};

// ======================== ADMIN AUTH MODAL ========================
function AdminAuthModal({
  onLogin,
  onClose,
}: {
  onLogin: (username: string) => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<AuthView>("login");
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [successMsg, setSuccessMsg] = useState("");
  const [loading, setLoading] = useState(false);

  // Register fields
  const [regUsername, setRegUsername] = useState("");
  const [regPassword, setRegPassword] = useState("");
  const [regConfirm, setRegConfirm] = useState("");

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setLoading(true);

    if (!username.trim()) {
      setErrorMsg("กรุณากรอกชื่อผู้ใช้ Admin");
      setLoading(false);
      return;
    }

    // Try Firestore users collection
    try {
      const snap = await getDocs(
        query(
          collection(db, "users"),
          where("username", "==", username.trim()),
          where("role", "==", "admin")
        )
      );
      if (!snap.empty) {
        const userData = snap.docs[0].data();
        if (userData.password === password) {
          setLoading(false);
          onLogin(username.trim());
          return;
        }
      }
    } catch (_) {
      /* fallback below */
    }

    // Fallback: hardcoded passwords
    const savedAdminPass = localStorage.getItem("47manage_admin_pass") || "admin";
    if (password === savedAdminPass || password === "47family" || password === "admin") {
      setLoading(false);
      onLogin(username.trim());
    } else {
      setErrorMsg("รหัสผ่านไม่ถูกต้อง");
      setLoading(false);
    }
  };

  const handleRegister = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setSuccessMsg("");

    if (!regUsername.trim()) {
      setErrorMsg("กรุณากรอกชื่อผู้ใช้");
      return;
    }
    if (regPassword.length < 4) {
      setErrorMsg("รหัสผ่านต้องมีอย่างน้อย 4 ตัวอักษร");
      return;
    }
    if (regPassword !== regConfirm) {
      setErrorMsg("รหัสผ่านไม่ตรงกัน");
      return;
    }

    setLoading(true);
    try {
      // Check if username already exists
      const existing = await getDocs(
        query(collection(db, "users"), where("username", "==", regUsername.trim()))
      );
      if (!existing.empty) {
        setErrorMsg("ชื่อผู้ใช้นี้มีอยู่แล้ว กรุณาเลือกชื่ออื่น");
        setLoading(false);
        return;
      }

      await addDoc(collection(db, "users"), {
        username: regUsername.trim(),
        password: regPassword,
        role: "admin",
        createdAt: serverTimestamp(),
      });

      setSuccessMsg(`สมัครบัญชี Admin สำเร็จ! "${regUsername.trim()}" สามารถเข้าสู่ระบบได้ทันที`);
      setRegUsername("");
      setRegPassword("");
      setRegConfirm("");
      setLoading(false);
      setTimeout(() => {
        setView("login");
        setUsername(regUsername.trim());
        setSuccessMsg("");
      }, 1500);
    } catch (err: any) {
      setErrorMsg("สมัครไม่สำเร็จ: " + err.message);
      setLoading(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal"
        onMouseDown={(e) => e.stopPropagation()}
        style={{ width: "420px", maxWidth: "92vw" }}
      >
        <button type="button" className="modal-close" onClick={onClose} title="ปิด">
          ×
        </button>
        <div style={{ textAlign: "center", marginBottom: "16px" }}>
          <img
            src={logoUrl}
            alt="47Revenge Logo"
            style={{
              width: "52px",
              height: "52px",
              borderRadius: "12px",
              margin: "0 auto 10px auto",
              display: "block",
              boxShadow: "0 4px 14px rgba(23, 107, 202, 0.25)"
            }}
          />
          <span className="eyebrow" style={{ color: "#176bca" }}>เฉพาะผู้ดูแลระบบ (Admin Only)</span>
          <h2 style={{ margin: "4px 0 6px 0", fontSize: "20px" }}>
            {view === "login" ? "เข้าสู่ระบบ Admin" : "สมัครบัญชี Admin ใหม่"}
          </h2>
          <p style={{ margin: 0, fontSize: "12px", color: "#64748b" }}>
            {view === "login"
              ? "ระบบจัดการและบันทึกข้อมูลกิลด์ 47Revenge"
              : "สร้างบัญชีผู้ดูแลระบบเพื่อเข้าจัดการข้อมูล"}
          </p>
        </div>

        {/* Tab switch */}
        <div className="role-switch" style={{ marginBottom: "16px" }}>
          <button
            type="button"
            className={view === "login" ? "active" : ""}
            onClick={() => {
              setView("login");
              setErrorMsg("");
              setSuccessMsg("");
            }}
          >
            เข้าสู่ระบบ Admin
          </button>
          <button
            type="button"
            className={view === "register" ? "active" : ""}
            onClick={() => {
              setView("register");
              setErrorMsg("");
              setSuccessMsg("");
            }}
          >
            สมัครบัญชี Admin
          </button>
        </div>

        {view === "login" ? (
          <form onSubmit={handleLogin}>
            <label className="field">
              <span>ชื่อผู้ใช้ Admin (Username)</span>
              <input
                type="text"
                required
                autoFocus
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="เช่น admin"
              />
            </label>

            <label className="field">
              <span>รหัสผ่าน (Password)</span>
              <div className="password-wrap">
                <input
                  type={showPassword ? "text" : "password"}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="กรอกรหัสผ่าน Admin"
                />
                <button type="button" onClick={() => setShowPassword(!showPassword)}>
                  {showPassword ? "ซ่อน" : "แสดง"}
                </button>
              </div>
            </label>

            {errorMsg && (
              <p style={{ color: "#d9534f", fontSize: "12px", marginBottom: "12px", textAlign: "center" }}>
                {errorMsg}
              </p>
            )}

            <button
              type="submit"
              className="primary-button"
              disabled={loading}
              style={{ width: "100%", height: "42px", fontSize: "14px", marginTop: "8px" }}
            >
              {loading ? "กำลังตรวจสอบ..." : "เข้าสู่ระบบผู้ดูแล"}
            </button>

            <p style={{ fontSize: "11px", color: "#94a3b8", textAlign: "center", marginTop: "12px", lineHeight: "1.5" }}>
              รหัสเริ่มต้นคือ <code>admin</code> หรือ <code>47family</code><br />
              สมาชิกทั่วไปสามารถปิดหน้านี้เพื่อเข้าเยี่ยมชมได้ทันที
            </p>
          </form>
        ) : (
          <form onSubmit={handleRegister}>
            <label className="field">
              <span>ชื่อผู้ใช้ Admin ใหม่ (Username)</span>
              <input
                required
                autoFocus
                value={regUsername}
                onChange={(e) => setRegUsername(e.target.value)}
                placeholder="เช่น Admin_Arm"
              />
            </label>

            <label className="field">
              <span>รหัสผ่าน (Password)</span>
              <div className="password-wrap">
                <input
                  type={showPassword ? "text" : "password"}
                  required
                  value={regPassword}
                  onChange={(e) => setRegPassword(e.target.value)}
                  placeholder="อย่างน้อย 4 ตัวอักษร"
                />
                <button type="button" onClick={() => setShowPassword(!showPassword)}>
                  {showPassword ? "ซ่อน" : "แสดง"}
                </button>
              </div>
            </label>

            <label className="field">
              <span>ยืนยันรหัสผ่าน</span>
              <input
                type={showPassword ? "text" : "password"}
                required
                value={regConfirm}
                onChange={(e) => setRegConfirm(e.target.value)}
                placeholder="กรอกรหัสผ่านอีกครั้ง"
              />
            </label>

            {errorMsg && (
              <p style={{ color: "#d9534f", fontSize: "12px", marginBottom: "12px", textAlign: "center" }}>
                {errorMsg}
              </p>
            )}
            {successMsg && (
              <p style={{ color: "#27ae60", fontSize: "12px", marginBottom: "12px", textAlign: "center" }}>
                {successMsg}
              </p>
            )}

            <button
              type="submit"
              className="primary-button"
              disabled={loading}
              style={{ width: "100%", height: "42px", fontSize: "14px", marginTop: "8px" }}
            >
              {loading ? "กำลังสมัคร..." : "สร้างบัญชี Admin"}
            </button>
          </form>
        )}

        <div style={{ marginTop: "16px", textAlign: "center" }}>
          <button
            type="button"
            className="outline-button"
            style={{ width: "100%", fontSize: "12px" }}
            onClick={onClose}
          >
            ยกเลิก / เข้าใช้งานในฐานะสมาชิกผู้เยี่ยมชม
          </button>
        </div>
      </div>
    </div>
  );
}

// ======================== AVATAR COMPONENT ========================
function PlayerAvatar({ player, small = false }: { player?: Player; small?: boolean }) {
  if (!player) return <span className={`avatar ${small ? "small" : ""}`} style={{ background: "#999" }}>?</span>;
  return (
    <span
      className={`avatar ${small ? "small" : ""}`}
      style={{ background: player.color }}
      title={player.name}
    >
      {player.name.replace("K.", "").trim().slice(0, 1)}
    </span>
  );
}

// ======================== PLAYER DETAIL MODAL ========================
function PlayerDetailModal({
  row,
  memberList,
  commissionRate,
  defaultCarryCount,
  onClose
}: {
  row: PaymentRow;
  memberList: Player[];
  commissionRate: number;
  defaultCarryCount: number;
  onClose: () => void;
}) {
  const carryCount = row.players.length || defaultCarryCount;
  const totalSale = row.sale;
  const totalCom = (totalSale * commissionRate) / 100;
  const totalWagePool = totalSale - totalCom;

  const comPlayer = memberList.find((p) => isPlayerMatch(p, row.commissionTo));
  const isMayaRow = Boolean(row.dungeon?.toLowerCase().includes("maya"));
  const cleanTier = isMayaRow ? row.tier.replace(/ชั้น\s*/gi, "") : row.tier;
  const cleanDiff = isMayaRow ? "" : row.difficulty;
  const diffLabel = [cleanDiff, cleanTier].filter(Boolean).join(" · ");

  const baseSum = (row.segments && row.segments.length > 0)
    ? row.segments.reduce((sum, s) => sum + (Number(s.price) || 0), 0)
    : 0;
  const scale = (baseSum > 0 && row.sale > 0) ? (row.sale / baseSum) : 1;
  const discountPct = (baseSum > 0 && row.sale < baseSum) ? Math.round((1 - row.sale / baseSum) * 100) : 0;

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal" style={{ maxHeight: "88vh", overflowY: "auto" }} onMouseDown={(e) => e.stopPropagation()}>
        <button type="button" className="modal-close" onClick={onClose}>×</button>
        <span className="eyebrow">รายละเอียดการลงดันเจี้ยน</span>
        <h2 style={{ fontSize: "18px", margin: "4px 0 2px" }}>
          {row.dungeon} {diffLabel && <span style={{ color: "#176bca", fontSize: "14px" }}>({diffLabel})</span>}
        </h2>
        <p style={{ fontSize: "12px", color: "#777", marginBottom: "16px" }}>{row.date} · {row.time} น. · CTM: <strong>{row.ctm}</strong></p>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "10px", marginBottom: "18px" }}>
          <div style={{ background: "#f0f6fc", borderRadius: "8px", padding: "12px", textAlign: "center" }}>
            <small style={{ color: "#888", fontSize: "11px" }}>ยอดขายที่รับจริง</small>
            <strong style={{ display: "block", fontSize: "16px", color: "#172033" }}>฿{totalSale.toLocaleString()}</strong>
            {discountPct > 0 && <small style={{ color: "#e65100", fontSize: "10px" }}>ลด {discountPct}% จาก ฿{baseSum.toLocaleString()}</small>}
          </div>
          <div style={{ background: "#fdf3e7", borderRadius: "8px", padding: "12px", textAlign: "center" }}>
            <small style={{ color: "#888", fontSize: "11px" }}>ค่าคอม {commissionRate}%</small>
            <strong style={{ display: "block", fontSize: "16px", color: "#e67e22" }}>฿{formatMoney(totalCom)}</strong>
          </div>
          <div style={{ background: "#edfdf5", borderRadius: "8px", padding: "12px", textAlign: "center" }}>
            <small style={{ color: "#888", fontSize: "11px" }}>กองกลางค่าแรง</small>
            <strong style={{ display: "block", fontSize: "16px", color: "#27ae60" }}>฿{formatMoney(totalWagePool)}</strong>
          </div>
        </div>

        {/* Commission recipient */}
        {row.commissionTo && row.commissionTo !== "-" ? (
          <div style={{ background: "#fef9ec", border: "1px solid #f0d080", borderRadius: "8px", padding: "10px 14px", marginBottom: "16px", display: "flex", alignItems: "center", gap: "10px" }}>
            <span style={{ display: "inline-flex", color: "#e67e22" }}>{icons.coin}</span>
            <div>
              <small style={{ color: "#888", fontSize: "11px" }}>ผู้รับค่าคอมมิชชั่น</small>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "2px" }}>
                {comPlayer && <PlayerAvatar player={comPlayer} small />}
                <strong style={{ fontSize: "13px" }}>{row.commissionTo}</strong>
                <span style={{ color: "#e67e22", fontWeight: 700, fontSize: "13px" }}>฿{formatMoney(totalCom)}</span>
              </div>
            </div>
          </div>
        ) : (
          <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "8px 14px", marginBottom: "16px", display: "flex", alignItems: "center", gap: "10px" }}>
            <span style={{ display: "inline-flex", color: "#64748b" }}>{icons.coin}</span>
            <div>
              <small style={{ color: "#888", fontSize: "11px" }}>ผู้รับค่าคอมมิชชั่น</small>
              <div style={{ fontSize: "13px", color: "#64748b" }}>- (ไม่มีผู้รับค่าคอมมิชชั่น)</div>
            </div>
          </div>
        )}

        {/* Multi-Tier breakdown if exists and is split */}
        {isRowActuallySplit(row) && row.segments && row.segments.length > 0 && (
          <div style={{ marginBottom: "16px", background: "#f4f8fd", border: "1px solid #c9e0f8", borderRadius: "8px", padding: "12px" }}>
            <strong style={{ fontSize: "13px", display: "block", color: "#176bca", marginBottom: "8px" }}>
              การแบ่งช่วงและคนลง (Multi-Tier Breakdown)
            </strong>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {row.segments.map((seg, idx) => {
                const effectivePrice = (Number(seg.price) || 0) * scale;
                const segNet = effectivePrice * (1 - commissionRate / 100);
                const segPerPerson = segNet / (seg.players.length || 1);
                return (
                  <div key={idx} style={{ background: "#fff", border: "1px solid #e1eaf3", borderRadius: "6px", padding: "8px 12px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <strong style={{ fontSize: "13px", color: "#2c3e50" }}>
                        {isMayaRow ? "" : "ชั้น "}{seg.tierLabel.replace(/^ชั้น\s*/i, "")} (ฐาน ฿{seg.price.toLocaleString()}{scale !== 1 ? ` → ยอดคิดจริง ฿${formatMoney(effectivePrice)}` : ""})
                      </strong>
                      <span style={{ fontSize: "12px", color: "#27ae60", fontWeight: 700 }}>
                        แบ่งคนละ ฿{formatMoney(segPerPerson)}
                      </span>
                    </div>
                    <div style={{ fontSize: "11px", color: "#666", marginTop: "3px" }}>
                      ทีมแบกช่วงนี้: {seg.players.map((pid) => memberList.find((m) => m.id === pid || isPlayerMatch(m, pid))?.name || pid).join(", ") || "-"}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Per-player breakdown */}
        <div style={{ marginBottom: "16px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px" }}>
          <strong style={{ fontSize: "13px", display: "block", color: "#334155", marginBottom: "8px" }}>
            รายรับสุทธิของทีมแบก ({row.players.length} คน)
          </strong>
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {row.players.map((pid, idx) => {
              const p = memberList.find((m) => m.id === pid || isPlayerMatch(m, pid));
              const playerWage = getPlayerWageForRun(row, pid, commissionRate, defaultCarryCount, memberList);
              const playedTiers = (row.segments || [])
                .filter((s) => isPlayerInList(s.players, pid, memberList))
                .map((s) => isMayaRow ? s.tierLabel : `ชั้น ${s.tierLabel.replace(/^ชั้น\s*/i, "")}`);
              return (
                <div
                  key={pid + idx}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "10px",
                    padding: "10px 14px",
                    background: "#ffffff",
                    borderRadius: "6px",
                    border: "1px solid #e2e8f0"
                  }}
                >
                  <PlayerAvatar player={p} />
                  <div style={{ flex: 1 }}>
                    <strong style={{ fontSize: "13px" }}>{p?.name || pid}</strong>
                    <small style={{ display: "block", color: "#888", fontSize: "11px" }}>
                      {isRowActuallySplit(row) && row.segments && row.segments.length > 0
                        ? `ลง: ${playedTiers.join(", ") || "-"}`
                        : "ทีมแบก"}
                    </small>
                  </div>
                  <div style={{ textAlign: "right" }}>
                    <strong style={{ fontSize: "15px", color: "#27ae60" }}>฿{formatMoney(playerWage)}</strong>
                    <small style={{ display: "block", color: "#aaa", fontSize: "10px" }}>สุทธิหลังหักคอม</small>
                  </div>
                </div>
              );
            })}
            {row.players.length === 0 && (
              <p style={{ color: "#aaa", fontSize: "12px", textAlign: "center", padding: "16px" }}>ไม่มีข้อมูลทีมแบก</p>
            )}
          </div>
        </div>

        {/* Slip preview (contained, non-overflowing) */}
        {row.slip && (
          <div style={{ marginTop: "16px" }}>
            <strong style={{ fontSize: "13px", display: "block", marginBottom: "8px" }}>สลิปการโอนเงิน (คลิกเพื่อดูรูปเต็ม)</strong>
            <img
              src={row.slip}
              alt="Slip"
              className="slip-preview-img"
              onClick={() => window.open(row.slip)}
              title="คลิกเพื่อดูรูปขนาดเต็ม"
              style={{ cursor: "pointer" }}
            />
          </div>
        )}

        <button type="button" className="outline-button" style={{ marginTop: "16px", width: "100%" }} onClick={onClose}>
          ปิดหน้าต่าง
        </button>
      </div>
    </div>
  );
}

// ======================== DASHBOARD COMPONENT ========================
function Dashboard({
  role,
  username,
  onLogout,
  onOpenAdminLogin,
}: {
  role: Role;
  username: string;
  onLogout: () => void;
  onOpenAdminLogin: () => void;
}) {
  const [rows, setRows] = useState<PaymentRow[]>([]);
  const [memberList, setMemberList] = useState<Player[]>(DEFAULT_PLAYERS);
  const [dungeonTemplates, setDungeonTemplates] = useState<DungeonTemplate[]>(DEFAULT_DUNGEON_TEMPLATES);
  const [defaultCarryCount, setDefaultCarryCount] = useState<number>(4);
  const [commissionRate, setCommissionRate] = useState<number>(10);
  const [adminPass, setAdminPass] = useState<string>("admin");

  // Weekly Cycle Cutoff state
  const [lastCutoffTime, setLastCutoffTime] = useState<number | null>(null);
  const [currentCycleName, setCurrentCycleName] = useState<string>("");
  const [cycleHistory, setCycleHistory] = useState<CycleCutoff[]>([]);
  const [cycleViewMode, setCycleViewMode] = useState<string>("current"); // "current", "all", or cycle cutoff id
  const [showCutoffModal, setShowCutoffModal] = useState<boolean>(false);
  const [cutoffNote, setCutoffNote] = useState<string>("");
  const [newCycleNameInput, setNewCycleNameInput] = useState<string>("");
  const [editingCycle, setEditingCycle] = useState<{ id: string; name: string } | null>(null);
  const [editCycleNameVal, setEditCycleNameVal] = useState<string>("");

  const [page, setPage] = useState<Page>("overview");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [selectedDungeonFilter, setSelectedDungeonFilter] = useState("ทั้งหมด");
  const [dateFilter, setDateFilter] = useState("");
  const [filterDateFrom, setFilterDateFrom] = useState("");
  const [filterDateTo, setFilterDateTo] = useState("");

  // Reports page date filter state
  const [reportDateMode, setReportDateMode] = useState<"range" | "single">("range");
  const [reportDateFrom, setReportDateFrom] = useState<string>("");
  const [reportDateTo, setReportDateTo] = useState<string>("");
  const [reportSingleDate, setReportSingleDate] = useState<string>("");
  const [showAdd, setShowAdd] = useState(false);
  const [selectedRow, setSelectedRow] = useState<PaymentRow | null>(null);
  const [editRow, setEditRow] = useState<PaymentRow | null>(null);
  const [selectedPlayers, setSelectedPlayers] = useState<string[]>([]);
  const [currentSlipBase64, setCurrentSlipBase64] = useState<string>("");
  const [viewSlipUrl, setViewSlipUrl] = useState<string | null>(null);

  // Payment form: multi-tier selection & split-carry assignments
  const [formDungeonId, setFormDungeonId] = useState<string>("");
  const [formDiffName, setFormDiffName] = useState<string>("");
  const [formDate, setFormDate] = useState<string>(getNowDateStr);
  const [formTime, setFormTime] = useState<string>(getNowTimeStr);
  const [selectedTiers, setSelectedTiers] = useState<DungeonTier[]>([]);
  const [isSplitCarry, setIsSplitCarry] = useState<boolean>(false);
  const [tierPlayerMap, setTierPlayerMap] = useState<Record<string, string[]>>({});
  const [formSaleOverride, setFormSaleOverride] = useState<number>(0);
  const [formCommissionTo, setFormCommissionTo] = useState<string>("-");

  const [showMemberForm, setShowMemberForm] = useState(false);
  const [newMemberName, setNewMemberName] = useState("");
  const [editingPlayer, setEditingPlayer] = useState<Player | null>(null);
  const [editPlayerNameVal, setEditPlayerNameVal] = useState("");
  const [memberSearch, setMemberSearch] = useState("");
  const [logFilter, setLogFilter] = useState("ทั้งหมด");
  const [toast, setToast] = useState("");

  const [logs, setLogs] = useState<LogItem[]>([]);

  // Settings temp state
  const [tempAdminPass, setTempAdminPass] = useState("");
  // New dungeon template builder state
  const [newDungeonName, setNewDungeonName] = useState("");
  const [newDiffName, setNewDiffName] = useState("");
  const [newTiers, setNewTiers] = useState<DungeonTier[]>([{ label: "", price: 0 }]);
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null);

  // Settings: editing existing dungeon & difficulty states
  const [editingDungeonId, setEditingDungeonId] = useState<string | null>(null);
  const [editDungeonNameVal, setEditDungeonNameVal] = useState<string>("");
  const [editingDiffKey, setEditingDiffKey] = useState<string | null>(null); // "tmplId_diffName"
  const [editDiffNameVal, setEditDiffNameVal] = useState<string>("");
  const [editDiffTiers, setEditDiffTiers] = useState<DungeonTier[]>([]);

  // User accounts list for Admin management
  const [userAccounts, setUserAccounts] = useState<{ id: string; username: string; role: Role }[]>([]);

  const notify = (message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(""), 2500);
  };

  const addLog = async (action: string, target: string, type: string) => {
    try {
      await addDoc(collection(db, "logs"), {
        time: new Date().toLocaleString("th-TH"),
        user: username,
        action,
        target,
        type,
        createdAt: serverTimestamp()
      });
    } catch (e) {
      console.error("Log error", e);
    }
  };

  // ======================== FIRESTORE REALTIME SYNC ========================
  useEffect(() => {
    // 1. Sync Runs
    const qRuns = query(collection(db, "runs"), orderBy("createdAt", "desc"));
    const unsubRuns = onSnapshot(qRuns, (snapshot) => {
      const data: PaymentRow[] = [];
      snapshot.forEach((d) => {
        const val = d.data();
        const dungName = val.dungeon || val.detail || "Apo";
        const isMayaRow = dungName.toLowerCase().includes("maya");
        const rowDiff = isMayaRow ? "" : (val.difficulty || "");
        data.push({
          id: d.id,
          date: val.date || getNowDateStr(),
          time: val.time || getNowTimeStr(),
          dungeon: dungName,
          difficulty: rowDiff,
          tier: val.tier || "",
          ctm: val.ctm || val.customer || "-",
          price: Number(val.price || val.sale) || 0,
          sale: Number(val.sale || val.price) || 0,
          detail: val.detail || "",
          commissionTo: val.commissionTo || val.saleBy || "-",
          players: Array.isArray(val.players) ? val.players : (Array.isArray(val.carryPlayers) ? val.carryPlayers : []),
          segments: Array.isArray(val.segments) ? val.segments : undefined,
          splitCarry: val.splitCarry === true,
          slip: val.slip || val.slipUrl || undefined,
          createdAt: val.createdAt
        });
      });
      setRows(data);
    }, (err) => console.error("Runs sync error:", err));

    // 2. Sync Players
    const unsubPlayers = onSnapshot(collection(db, "players"), (snapshot) => {
      if (!snapshot.empty) {
        const data: Player[] = [];
        snapshot.forEach((d) => {
          const val = d.data();
          data.push({ id: d.id, name: val.name, color: val.color || "#2474ca" });
        });
        setMemberList(data);
      } else {
        setMemberList(DEFAULT_PLAYERS);
      }
    });

    // 3. Sync Settings
    const unsubSettings = onSnapshot(doc(db, "settings", "general"), (docSnap) => {
      if (docSnap.exists()) {
        const val = docSnap.data();
        if (val.commissionRate !== undefined) setCommissionRate(val.commissionRate);
        if (val.defaultCarryCount !== undefined) setDefaultCarryCount(val.defaultCarryCount);
        if (val.adminPass !== undefined) setAdminPass(val.adminPass);
      }
    });

    const unsubDungeons = onSnapshot(doc(db, "settings", "dungeons"), (docSnap) => {
      if (docSnap.exists()) {
        const val = docSnap.data();
        // Load dungeon template system and sanitize Maya difficulties (remove any accidental Nightmare)
        if (Array.isArray(val.templates) && val.templates.length > 0) {
          let hadMayaNightmare = false;
          const sanitized = val.templates.map((tmpl: DungeonTemplate) => {
            const isMayaTmpl = tmpl.id.toLowerCase().includes("maya") || tmpl.name.toLowerCase().includes("maya");
            if (isMayaTmpl) {
              const cleanedDiffs = (tmpl.difficulties || []).filter((diff) => {
                const isNm = diff.name.toLowerCase().includes("nightmare");
                if (isNm) hadMayaNightmare = true;
                return !isNm;
              });
              return {
                ...tmpl,
                difficulties: cleanedDiffs.length > 0 ? cleanedDiffs : [{ name: "ระดับเดียว", tiers: [{ label: "เต็มรอบ", price: 0 }] }],
              };
            }
            return tmpl;
          });
          setDungeonTemplates(sanitized);
          if (hadMayaNightmare) {
            setDoc(doc(db, "settings", "dungeons"), { templates: sanitized }).catch(() => {});
          }
        }
      }
    });

    // 4. Sync Logs
    const qLogs = query(collection(db, "logs"), orderBy("createdAt", "desc"));
    const unsubLogs = onSnapshot(qLogs, (snapshot) => {
      const data: LogItem[] = [];
      snapshot.forEach((d) => {
        const val = d.data();
        data.push({
          id: d.id,
          time: val.time || "เมื่อสักครู่",
          user: val.user || "ระบบ",
          action: val.action || "",
          target: val.target || "",
          type: val.type || "ระบบ"
        });
      });
      setLogs(data.slice(0, 40));
    });

    // 5. Sync User Accounts (for Admin management)
    const unsubUsers = onSnapshot(collection(db, "users"), (snapshot) => {
      const data: { id: string; username: string; role: Role }[] = [];
      snapshot.forEach((d) => {
        const val = d.data();
        data.push({
          id: d.id,
          username: val.username || d.id,
          role: (val.role as Role) || "member",
        });
      });
      setUserAccounts(data);
    }, (err) => console.error("Users sync error:", err));

    // 6. Sync Cycle Cutoff
    const unsubCycle = onSnapshot(doc(db, "settings", "cycle"), (docSnap) => {
      if (docSnap.exists()) {
        const val = docSnap.data();
        if (val.lastCutoffTime !== undefined) {
          setLastCutoffTime(val.lastCutoffTime);
        }
        if (val.currentCycleName !== undefined) {
          setCurrentCycleName(val.currentCycleName || "");
        }
        if (Array.isArray(val.history)) {
          setCycleHistory(val.history);
        }
      }
    });

    return () => {
      unsubRuns();
      unsubPlayers();
      unsubSettings();
      unsubDungeons();
      unsubLogs();
      unsubUsers();
      unsubCycle();
    };
  }, []);

  // Helper: check if a row matches the selected dungeon/difficulty filter
  const matchesDungeonFilter = (row: PaymentRow, filterKey: string): boolean => {
    if (!filterKey || filterKey === "ทั้งหมด" || filterKey === "all") return true;

    const rowDungeon = (row.dungeon || "").trim().toLowerCase();
    const rowDiff = (row.difficulty || "").trim().toLowerCase();
    const rowTier = (row.tier || "").trim().toLowerCase();
    const combined = `${rowDungeon} ${rowDiff} ${rowTier}`;

    // Filter by specific difficulty e.g. "diff:Apo:Nightmare"
    if (filterKey.startsWith("diff:")) {
      const parts = filterKey.split(":");
      const fDungeon = (parts[1] || "").toLowerCase();
      const fDiff = (parts[2] || "").toLowerCase();

      // Direct match
      const dMatch = rowDungeon === fDungeon || rowDungeon.includes(fDungeon) || fDungeon.includes(rowDungeon);
      const diffMatch = rowDiff === fDiff || rowDiff.includes(fDiff) || fDiff.includes(rowDiff);
      if (dMatch && diffMatch) return true;

      // Smart match for Apo difficulties across legacy rows (e.g. "Apo NM 1-5", "Apo 4-5", etc.)
      if (fDungeon.includes("apo") || rowDungeon.includes("apo")) {
        if (fDiff.includes("nightmare") || fDiff === "nm") {
          return combined.includes("nightmare") || combined.includes("nm") || rowDiff === "nightmare";
        }
        if (fDiff.includes("hell")) {
          return combined.includes("hell") || rowDiff === "hell";
        }
        if (fDiff.includes("hard")) {
          return combined.includes("hard") || rowDiff === "hard";
        }
      }

      return false;
    }

    // Filter by entire dungeon e.g. "dungeon:Apo" or "dungeon:Maya95"
    if (filterKey.startsWith("dungeon:")) {
      const fDungeon = filterKey.replace("dungeon:", "").trim().toLowerCase();
      if (fDungeon.startsWith("maya") && rowDungeon.startsWith("maya")) return true;
      if (fDungeon.startsWith("apo") && rowDungeon.startsWith("apo")) return true;
      return rowDungeon === fDungeon || rowDungeon.includes(fDungeon) || fDungeon.includes(rowDungeon);
    }

    // Direct fallback
    return row.dungeon === filterKey || rowDungeon.includes(filterKey.toLowerCase());
  };

  // Filtered rows
  const filteredRows = useMemo(() => {
    return rows.filter((row) => {
      const matchDungeon = matchesDungeonFilter(row, selectedDungeonFilter);
      const matchDate = !dateFilter || row.date.toLowerCase().includes(dateFilter.toLowerCase());
      // Date range filter
      let matchFrom = true;
      let matchTo = true;
      if (filterDateFrom || filterDateTo) {
        const rowDate = getRowComparableDate(row);
        if (filterDateFrom) {
          const from = parseInputDate(filterDateFrom);
          if (!rowDate || (from && rowDate < from)) matchFrom = false;
        }
        if (filterDateTo) {
          const to = parseInputDate(filterDateTo);
          if (to) to.setHours(23, 59, 59, 999);
          if (!rowDate || (to && rowDate > to)) matchTo = false;
        }
      }
      return matchDungeon && matchDate && matchFrom && matchTo;
    });
  }, [rows, selectedDungeonFilter, dateFilter, filterDateFrom, filterDateTo]);

  const total = filteredRows.reduce((sum, row) => sum + row.sale, 0);
  const commission = total * (commissionRate / 100);
  const payout = total - commission;
  const activePlayerIds = new Set(filteredRows.flatMap((row) => row.players));

  // Derived filter options: separates dungeons and difficulties (e.g. Apo (ทั้งหมด), Apo Nightmare, Apo Hard, Apo Hell, Maya95)
  const dungeonFilterOptions = useMemo(() => {
    const list: { value: string; label: string }[] = [];
    const seenDungNames = new Set<string>();

    dungeonTemplates.forEach((tmpl) => {
      seenDungNames.add(tmpl.name.toLowerCase());
      const isMayaTmpl = tmpl.id.toLowerCase().includes("maya") || tmpl.name.toLowerCase().includes("maya");
      if (!isMayaTmpl && tmpl.difficulties && tmpl.difficulties.length > 1) {
        list.push({ value: `dungeon:${tmpl.name}`, label: `${tmpl.name} (ทั้งหมด)` });
        tmpl.difficulties.forEach((diff) => {
          list.push({ value: `diff:${tmpl.name}:${diff.name}`, label: `${tmpl.name} ${diff.name}` });
        });
      } else if (!isMayaTmpl && tmpl.difficulties && tmpl.difficulties.length === 1 && tmpl.difficulties[0].name && tmpl.difficulties[0].name !== "ระดับเดียว") {
        list.push({ value: `dungeon:${tmpl.name}`, label: `${tmpl.name} (${tmpl.difficulties[0].name})` });
      } else {
        list.push({ value: `dungeon:${tmpl.name}`, label: tmpl.name });
      }
    });

    // Check for any legacy row dungeons not covered by templates
    rows.forEach((r) => {
      if (!r.dungeon) return;
      const dLower = r.dungeon.toLowerCase();
      const covered = Array.from(seenDungNames).some((known) =>
        dLower.includes(known) || known.includes(dLower) || (dLower.startsWith("maya") && known.startsWith("maya")) || (dLower.startsWith("apo") && known.startsWith("apo"))
      );
      if (!covered && !list.some((opt) => opt.value === r.dungeon)) {
        list.push({ value: r.dungeon, label: r.dungeon });
      }
    });

    return list;
  }, [dungeonTemplates, rows]);

  // Derived flat list of dungeon names for filter dropdowns (kept for backward compatibility)
  const allDungeonNames = useMemo(() =>
    Array.from(new Set(rows.map((r) => r.dungeon).filter(Boolean))),
    [rows]
  );

  // Derived: selected dungeon template & difficulty
  const selectedTemplate = useMemo(() =>
    dungeonTemplates.find((t) => t.id === formDungeonId) || dungeonTemplates[0],
    [dungeonTemplates, formDungeonId]
  );
  const isMaya = useMemo(() =>
    Boolean(selectedTemplate && (selectedTemplate.id.toLowerCase().includes("maya") || selectedTemplate.name.toLowerCase().includes("maya"))),
    [selectedTemplate]
  );
  const selectedDiff = useMemo(() => {
    if (isMaya) return selectedTemplate?.difficulties[0];
    return selectedTemplate?.difficulties.find((d) => d.name === formDiffName) || selectedTemplate?.difficulties[0];
  }, [selectedTemplate, formDiffName, isMaya]);

  // Aggregated list: memberList + any player / commission recipient mentioned in rows
  const allActivePlayers = useMemo(() => {
    const map = new Map<string, Player>();
    memberList.forEach((m) => map.set(m.id, m));

    rows.forEach((r) => {
      // Check commission recipient
      if (r.commissionTo && r.commissionTo !== "-" && r.commissionTo !== "ไม่ระบุ") {
        const found = memberList.find((m) => isPlayerMatch(m, r.commissionTo));
        if (!found) {
          const key = "ext_" + r.commissionTo.toLowerCase();
          if (!map.has(key)) {
            map.set(key, {
              id: key,
              name: r.commissionTo,
              color: PLAYER_COLORS[map.size % PLAYER_COLORS.length],
            });
          }
        }
      }
      // Check player IDs
      if (Array.isArray(r.players)) {
        r.players.forEach((pid) => {
          if (!map.has(pid) && !memberList.some((m) => m.id === pid || isPlayerMatch(m, pid))) {
            map.set(pid, {
              id: pid,
              name: pid,
              color: PLAYER_COLORS[map.size % PLAYER_COLORS.length],
            });
          }
        });
      }
    });

    return Array.from(map.values());
  }, [memberList, rows]);

  // Filter rows belonging to the current cycle (since last cutoff)
  const currentCycleRows = useMemo(() => {
    if (!lastCutoffTime) return rows;
    return rows.filter((r) => getRowTimestamp(r) >= lastCutoffTime);
  }, [rows, lastCutoffTime]);

  // Rows selected for the weekly summary based on cycleViewMode ("current", "all", or cycle cutoff id)
  const displayedRowsForSummary = useMemo(() => {
    if (cycleViewMode === "all") return rows;
    if (cycleViewMode === "current") return currentCycleRows;
    const past = cycleHistory.find((c) => c.id === cycleViewMode);
    if (past) {
      const idx = cycleHistory.findIndex((c) => c.id === cycleViewMode);
      const prevTime = idx < cycleHistory.length - 1 ? cycleHistory[idx + 1].cutoffTimestamp : 0;
      return rows.filter((r) => {
        const t = getRowTimestamp(r);
        return t <= past.cutoffTimestamp && t >= prevTime;
      });
    }
    return currentCycleRows;
  }, [cycleViewMode, rows, currentCycleRows, cycleHistory]);

  // Shared helper: calculate per-player wage & commission summary for a given set of rows
  const summarizePlayersForRows = (targetRows: PaymentRow[]) => {
    return allActivePlayers
      .map((p) => {
        const pRuns = targetRows.filter((r) => r.players.includes(p.id) || r.players.some((x) => isPlayerMatch(p, x)));
        const wage = pRuns.reduce((sum, r) => sum + getPlayerWageForRun(r, p.id, commissionRate, defaultCarryCount, memberList), 0);
        const com = targetRows
          .filter((r) => r.commissionTo && r.commissionTo !== "-" && isPlayerMatch(p, r.commissionTo))
          .reduce((sum, r) => sum + (r.sale * commissionRate) / 100, 0);

        return { ...p, rounds: pRuns.length, wage, com, grand: wage + com };
      })
      .filter((p) => p.grand > 0 || p.rounds > 0)
      .sort((a, b) => b.grand - a.grand);
  };

  // Weekly income summary (calculated from selected cycle / current cycle rows)
  const weeklySummary = useMemo(
    () => summarizePlayersForRows(displayedRowsForSummary),
    [displayedRowsForSummary, allActivePlayers, commissionRate, defaultCarryCount, memberList]
  );

  // Reports page filtered rows & summary
  const reportRows = useMemo(() => {
    return rows.filter((row) => {
      if (reportDateMode === "single") {
        if (!reportSingleDate) return true;
        const target = parseInputDate(reportSingleDate);
        const rowDate = getRowComparableDate(row);
        if (!target || !rowDate) return false;
        return (
          rowDate.getFullYear() === target.getFullYear() &&
          rowDate.getMonth() === target.getMonth() &&
          rowDate.getDate() === target.getDate()
        );
      }
      if (!reportDateFrom && !reportDateTo) return true;
      const rowDate = getRowComparableDate(row);
      if (!rowDate) return false;
      if (reportDateFrom) {
        const from = parseInputDate(reportDateFrom);
        if (from && rowDate < from) return false;
      }
      if (reportDateTo) {
        const to = parseInputDate(reportDateTo);
        if (to) {
          to.setHours(23, 59, 59, 999);
          if (rowDate > to) return false;
        }
      }
      return true;
    });
  }, [rows, reportDateMode, reportDateFrom, reportDateTo, reportSingleDate]);

  const reportTotal = useMemo(() => reportRows.reduce((sum, r) => sum + r.sale, 0), [reportRows]);
  const reportCommission = reportTotal * (commissionRate / 100);
  const reportPayout = reportTotal - reportCommission;
  const reportSummary = useMemo(
    () => summarizePlayersForRows(reportRows),
    [reportRows, allActivePlayers, commissionRate, defaultCarryCount, memberList]
  );

  const reportDateLabel = useMemo(() => {
    if (reportDateMode === "single" && reportSingleDate) {
      return `วันที่ ${formatThaiDateFromYmd(reportSingleDate)}`;
    }
    if (reportDateMode === "range") {
      if (reportDateFrom && reportDateTo) {
        return `วันที่ ${formatThaiDateFromYmd(reportDateFrom)} – ${formatThaiDateFromYmd(reportDateTo)}`;
      }
      if (reportDateFrom) {
        return `ตั้งแต่วันที่ ${formatThaiDateFromYmd(reportDateFrom)}`;
      }
      if (reportDateTo) {
        return `ถึงวันที่ ${formatThaiDateFromYmd(reportDateTo)}`;
      }
    }
    return "ทั้งหมดในระบบ";
  }, [reportDateMode, reportSingleDate, reportDateFrom, reportDateTo]);

  const pageTitles: Record<Page, [string, string]> = {
    overview: ["ภาพรวมค่าตอบแทน", "ติดตามรายได้ ส่วนแบ่งของทีม และสถิติล่าสุด"],
    payments: ["รายการค่าตอบแทน", "จัดการรายการเล่น สลิป และส่วนแบ่งทั้งหมด"],
    members: ["สมาชิกทีม", "รายชื่อสมาชิกและยอดรายได้สะสมของแต่ละคน"],
    reports: ["รายงานสรุป", "วิเคราะห์ยอดขาย ค่าคอม และส่วนแบ่งผู้เล่น"],
    logs: ["Log History", "ประวัติการใช้งานและการเปลี่ยนแปลงในระบบ"],
    settings: ["ตั้งค่าระบบ", "กำหนดรายชื่อดันเจี้ยน ความยาก ราคา และกติกา"],
  };

  const toggleSelectedPlayer = (playerId: string) => {
    setSelectedPlayers((current) => {
      if (current.includes(playerId)) {
        return current.filter((id) => id !== playerId);
      }
      if (current.length >= defaultCarryCount) {
        notify(`เลือกคนแบกได้สูงสุด ${defaultCarryCount} คน (ตามที่ตั้งค่าระบบไว้)`);
        return current;
      }
      return [...current, playerId];
    });
  };

  const openAdd = () => {
    setSelectedPlayers([]);
    setCurrentSlipBase64("");
    setIsSplitCarry(false);
    setTierPlayerMap({});
    const firstTemplate = dungeonTemplates[0];
    const isMayaFirst = Boolean(firstTemplate && (firstTemplate.id.toLowerCase().includes("maya") || firstTemplate.name.toLowerCase().includes("maya")));
    const firstDiff = isMayaFirst ? undefined : firstTemplate?.difficulties[0];
    setFormDungeonId(firstTemplate?.id || "");
    setFormDiffName(firstDiff?.name || "");
    setFormCommissionTo("-");

    // Fresh timestamp for date and time
    setFormDate(getNowDateStr());
    setFormTime(getNowTimeStr());

    // Start with no tiers selected — user picks manually
    setSelectedTiers([]);
    setFormSaleOverride(0);
    setShowAdd(true);
  };

  useEffect(() => {
    if (showAdd && !editRow) {
      setFormDate(getNowDateStr());
      setFormTime(getNowTimeStr());
    }
  }, [showAdd, editRow]);

  const openEdit = (row: PaymentRow) => {
    setCurrentSlipBase64(row.slip || "");
    const tmpl = dungeonTemplates.find((t) => t.name === row.dungeon) || dungeonTemplates[0];
    const diff = tmpl?.difficulties.find((d) => d.name === row.difficulty) || tmpl?.difficulties[0];
    const isMayaRun = Boolean(row.dungeon?.toLowerCase().includes("maya"));
    setFormDungeonId(tmpl?.id || "");
    setFormDiffName(isMayaRun ? "" : (row.difficulty || diff?.name || ""));
    setFormSaleOverride(row.sale);
    setFormDate(row.date || getNowDateStr());
    setFormTime(row.time || getNowTimeStr());
    setFormCommissionTo(row.commissionTo || "-");

    // Check if was split using robust isRowActuallySplit
    const hasSegments = Array.isArray(row.segments) && row.segments.length > 0;
    const wasSplit = isRowActuallySplit(row);

    if (hasSegments && row.segments) {
      // Reconstitute selected tiers with custom prices from saved segments
      const tiers: DungeonTier[] = row.segments.map((s) => ({
        label: s.tierLabel,
        price: Number(s.price) || 0,
      }));
      setSelectedTiers(tiers);
      setIsSplitCarry(wasSplit);

      if (wasSplit) {
        // Restore per-tier player assignments
        const map: Record<string, string[]> = {};
        row.segments.forEach((s) => { map[s.tierLabel] = s.players; });
        setTierPlayerMap(map);
        setSelectedPlayers(row.players || []);
      } else {
        // Shared-carry: players array is the same for all tiers
        setTierPlayerMap({});
        setSelectedPlayers(row.players || []);
      }
    } else {
      setIsSplitCarry(false);
      setTierPlayerMap({});
      setSelectedPlayers(row.players || []);
      const matchingTiers = matchTiersFromTierStr(row.tier, diff?.tiers || []);
      const perFloor = matchingTiers.length > 0 ? Math.round(row.sale / matchingTiers.length) : 0;
      setSelectedTiers(
        matchingTiers.length > 0
          ? matchingTiers.map((t) => ({ ...t, price: perFloor }))
          : diff?.tiers ? diff.tiers.map((t) => ({ ...t, price: 0 })) : []
      );
    }
    setEditRow(row);
  };

  // ======================== SLIP UPLOAD HANDLER ========================
  const handleSlipFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement("canvas");
        let w = img.width, h = img.height;
        const max = 900;
        if (w > max || h > max) {
          if (w > h) { h = Math.round((h * max) / w); w = max; }
          else { w = Math.round((w * max) / h); h = max; }
        }
        canvas.width = w; canvas.height = h;
        canvas.getContext("2d")?.drawImage(img, 0, 0, w, h);
        setCurrentSlipBase64(canvas.toDataURL("image/jpeg", 0.75));
      };
      img.src = ev.target?.result as string;
    };
    reader.readAsDataURL(file);
  };

  // ======================== SAVE PAYMENT (FIRESTORE) ========================
  const savePayment = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selectedTiers.length === 0) {
      notify("กรุณาเลือกช่วงชั้นอย่างน้อย 1 ชั้น");
      return;
    }

    const data = new FormData(event.currentTarget);
    const saleAmount = Number(data.get("sale")) || formSaleOverride || 0;
    const ctmName = String(data.get("ctm"));
    const detailText = String(data.get("detail"));
    const dateVal = formDate || String(data.get("date") || "") || getNowDateStr();
    const timeVal = formTime || String(data.get("time") || "") || getNowTimeStr();
    const commissionToVal = formCommissionTo || String(data.get("commissionTo") || "-");

    const tmpl = dungeonTemplates.find((t) => t.id === formDungeonId) || selectedTemplate;
    const isMaya = Boolean(tmpl && (tmpl.id.toLowerCase().includes("maya") || tmpl.name.toLowerCase().includes("maya")));
    const dungeonName = tmpl?.name || "ไม่ระบุ";
    const diffName = isMaya ? "" : (formDiffName === "ระดับเดียว" ? "" : formDiffName);

    let finalPlayers: string[] = [];
    let segments: RunSegment[] = [];

    if (isSplitCarry) {
      // Expand range tiers (e.g. "เหมา 1-5") into individual floor tiers for per-floor assignment
      const tiersForSplit = expandTiersForSplit(selectedTiers, selectedDiff?.tiers);
      for (const t of tiersForSplit) {
        const assigned = tierPlayerMap[t.label] || [];
        if (assigned.length === 0) {
          notify(isMaya ? `กรุณาเลือกคนแบกสำหรับ ${t.label}` : `กรุณาเลือกคนแบกสำหรับชั้น ${t.label}`);
          return;
        }
        if (assigned.length > defaultCarryCount) {
          notify(isMaya ? `${t.label} เลือกคนแบกเกินจำนวนสูงสุด (สูงสุด ${defaultCarryCount} คน)` : `ชั้น ${t.label} เลือกคนแบกเกินจำนวนสูงสุด (สูงสุด ${defaultCarryCount} คน)`);
          return;
        }
      }
      segments = tiersForSplit.map((t) => ({
        tierLabel: t.label,
        price: t.price,
        players: tierPlayerMap[t.label] || [],
      }));
      finalPlayers = Array.from(new Set(segments.flatMap((s) => s.players)));
    } else {
      if (selectedPlayers.length === 0) {
        notify("กรุณาเลือกผู้เล่นทีมแบกอย่างน้อย 1 คน");
        return;
      }
      if (selectedPlayers.length > defaultCarryCount) {
        notify(`เลือกคนแบกเกินจำนวนสูงสุดที่ตั้งไว้ (เลือกได้สูงสุด ${defaultCarryCount} คน)`);
        return;
      }
      segments = selectedTiers.map((t) => ({
        tierLabel: t.label,
        price: t.price,
        players: selectedPlayers,
      }));
      finalPlayers = [...selectedPlayers];
    }

    let tierLbl = "";
    if (isMaya) {
      tierLbl = selectedTiers.map((t) => t.label.replace(/^ชั้น\s*/i, "")).join(", ");
    } else {
      const numericFloors = selectedTiers
        .map((t) => parseInt(t.label.replace(/\D/g, ""), 10))
        .filter((n) => !isNaN(n))
        .sort((a, b) => a - b);
      const isContiguous =
        numericFloors.length > 1 &&
        numericFloors.length === (numericFloors[numericFloors.length - 1] - numericFloors[0] + 1);

      if (isContiguous) {
        tierLbl = `ชั้น ${numericFloors[0]}-${numericFloors[numericFloors.length - 1]}`;
      } else if (selectedTiers.length === 1 && /\d+\s*-\s*\d+/.test(selectedTiers[0].label)) {
        tierLbl = selectedTiers[0].label;
      } else {
        tierLbl = selectedTiers.map((t) => (t.label.startsWith("ชั้น") ? t.label : `ชั้น ${t.label}`)).join(", ");
      }
    }

    const payload = {
      date: dateVal,
      time: timeVal,
      dungeon: dungeonName,
      difficulty: diffName,
      tier: tierLbl,
      ctm: ctmName,
      customer: ctmName,
      price: saleAmount,
      sale: saleAmount,
      detail: detailText,
      commissionTo: commissionToVal,
      saleBy: commissionToVal,
      players: finalPlayers,
      carryPlayers: finalPlayers,
      segments: segments,
      splitCarry: isSplitCarry,
      slip: currentSlipBase64 || null,
      slipUrl: currentSlipBase64 || null,
      updatedAt: serverTimestamp(),
    };

    const displayLabel = [dungeonName, diffName, tierLbl].filter(Boolean).join(" · ");
    try {
      if (editRow) {
        await updateDoc(doc(db, "runs", editRow.id), payload);
        await addLog("แก้ไขรายการ", `${displayLabel} (฿${saleAmount}) - ${ctmName}`, "แก้ไข");
        notify("บันทึกการแก้ไขรอบแล้ว");
      } else {
        await addDoc(collection(db, "runs"), {
          ...payload,
          createdAt: serverTimestamp()
        });
        await addLog("เพิ่มรายการใหม่", `${displayLabel} (฿${saleAmount}) - ${ctmName}`, "สร้าง");
        notify("เพิ่มรอบดันเจี้ยนใหม่เรียบร้อยแล้ว");
      }
      setShowAdd(false);
      setEditRow(null);
    } catch (err: any) {
      alert("บันทึกไม่สำเร็จ: " + err.message);
    }
  };

  // ======================== DELETE PAYMENT ========================
  const deletePayment = async () => {
    if (!editRow) return;
    if (!confirm(`ยืนยันการลบรายการ "${editRow.dungeon}" (฿${editRow.sale}) หรือไม่?`)) return;
    try {
      await deleteDoc(doc(db, "runs", editRow.id));
      await addLog("ลบรายการ", `${editRow.dungeon} (฿${editRow.sale})`, "ลบ");
      notify("ลบรายการแล้ว");
      setEditRow(null);
    } catch (err: any) {
      alert("ลบไม่สำเร็จ: " + err.message);
    }
  };

  // ======================== ADD MEMBER ========================
  const addMember = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nameToAdd = newMemberName.trim();
    if (!nameToAdd) {
      notify("กรุณากรอกชื่อสมาชิก");
      return;
    }
    const color = PLAYER_COLORS[memberList.length % PLAYER_COLORS.length];
    
    // Close modal immediately so the UI is responsive and never hangs
    setShowMemberForm(false);
    setNewMemberName("");
    notify(`กำลังเพิ่ม "${nameToAdd}" เข้าทีม...`);

    try {
      await addDoc(collection(db, "players"), {
        name: nameToAdd,
        color,
        createdAt: serverTimestamp()
      });
      // Add to local state immediately for instant visual update
      setMemberList((prev) => {
        if (prev.some((p) => p.name.toLowerCase() === nameToAdd.toLowerCase())) return prev;
        return [...prev, { id: "p_" + Date.now(), name: nameToAdd, color }];
      });
      await addLog("เพิ่มสมาชิก", nameToAdd, "สมาชิก");
      notify(`เพิ่ม "${nameToAdd}" เข้าทีมเรียบร้อยแล้ว`);
    } catch (err: any) {
      alert("เพิ่มสมาชิกไม่สำเร็จ: " + err.message);
    }
  };

  const handleDeleteMember = async (player: Player) => {
    if (!confirm(`ยืนยันลบสมาชิก "${player.name}" ออกจากทีม?`)) return;
    try {
      if (player.id && !player.id.startsWith("p") && !player.id.startsWith("ext_")) {
        await deleteDoc(doc(db, "players", player.id));
      } else {
        const q = query(collection(db, "players"), where("name", "==", player.name));
        const snap = await getDocs(q);
        if (!snap.empty) {
          for (const d of snap.docs) {
            await deleteDoc(doc(db, "players", d.id));
          }
        } else {
          try {
            await deleteDoc(doc(db, "players", player.id));
          } catch (_) {}
        }
      }
      setMemberList((prev) => prev.filter((p) => p.id !== player.id && p.name !== player.name));
      await addLog("ลบสมาชิก", player.name, "สมาชิก");
      notify(`ลบสมาชิก "${player.name}" เรียบร้อยแล้ว`);
    } catch (err: any) {
      alert("เกิดข้อผิดพลาดในการลบสมาชิก: " + err.message);
    }
  };

  const handleSavePlayerEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingPlayer || !editPlayerNameVal.trim()) return;
    const oldName = editingPlayer.name;
    const newName = editPlayerNameVal.trim();
    if (oldName === newName) {
      setEditingPlayer(null);
      return;
    }

    try {
      if (editingPlayer.id && !editingPlayer.id.startsWith("p_") && !editingPlayer.id.startsWith("temp_")) {
        try {
          await updateDoc(doc(db, "players", editingPlayer.id), { name: newName });
        } catch (_) {
          const q = query(collection(db, "players"), where("name", "==", oldName));
          const snap = await getDocs(q);
          for (const d of snap.docs) {
            await updateDoc(doc(db, "players", d.id), { name: newName });
          }
        }
      } else {
        const q = query(collection(db, "players"), where("name", "==", oldName));
        const snap = await getDocs(q);
        if (!snap.empty) {
          for (const d of snap.docs) {
            await updateDoc(doc(db, "players", d.id), { name: newName });
          }
        } else {
          await addDoc(collection(db, "players"), {
            name: newName,
            color: editingPlayer.color,
            createdAt: serverTimestamp()
          });
        }
      }

      setMemberList((prev) =>
        prev.map((p) => (p.id === editingPlayer.id || p.name === oldName ? { ...p, name: newName } : p))
      );
      await addLog("แก้ไขชื่อสมาชิก", `${oldName} → ${newName}`, "สมาชิก");
      notify(`เปลี่ยนชื่อเป็น "${newName}" เรียบร้อยแล้ว`);
      setEditingPlayer(null);
    } catch (err: any) {
      alert("แก้ไขชื่อไม่สำเร็จ: " + err.message);
    }
  };

  const handleDeleteUserAccount = async (u: { id: string; username: string; role: Role }) => {
    if (u.username === username) {
      alert("ไม่สามารถลบบัญชีของตัวเองที่กำลังล็อกอินอยู่ได้");
      return;
    }
    if (!confirm(`ยืนยันลบบัญชีผู้ใช้ "${u.username}" ออกจากระบบ?`)) return;
    try {
      await deleteDoc(doc(db, "users", u.id));
      await addLog("ลบบัญชีผู้ใช้", u.username, "ระบบ");
      notify(`ลบบัญชีผู้ใช้ "${u.username}" แล้ว`);
    } catch (err: any) {
      alert("เกิดข้อผิดพลาดในการลบบัญชี: " + err.message);
    }
  };

  const handleToggleUserRole = async (u: { id: string; username: string; role: Role }) => {
    const newRole: Role = u.role === "admin" ? "member" : "admin";
    if (!confirm(`ต้องการเปลี่ยนยศของ "${u.username}" เป็น ${newRole.toUpperCase()} หรือไม่?`)) return;
    try {
      await updateDoc(doc(db, "users", u.id), { role: newRole });
      await addLog("เปลี่ยนยศผู้ใช้", `${u.username} → ${newRole}`, "ระบบ");
      notify(`เปลี่ยนยศเป็น ${newRole} เรียบร้อยแล้ว`);
    } catch (err: any) {
      alert("เกิดข้อผิดพลาด: " + err.message);
    }
  };

  // ======================== SETTINGS HANDLERS ========================
  const saveDungeonTemplates = async (updated: DungeonTemplate[]) => {
    try {
      await setDoc(doc(db, "settings", "dungeons"), { templates: updated });
      setDungeonTemplates(updated);
    } catch (err: any) {
      alert("เกิดข้อผิดพลาด: " + err.message);
    }
  };

  const handleAddDungeonTemplate = async (e: FormEvent) => {
    e.preventDefault();
    if (!newDungeonName.trim()) return;
    const newTemplate: DungeonTemplate = {
      id: genId(),
      name: newDungeonName.trim(),
      difficulties: [],
    };
    const updated = [...dungeonTemplates, newTemplate];
    await saveDungeonTemplates(updated);
    await addLog("เพิ่มดันเจี้ยน", newDungeonName.trim(), "ระบบ");
    notify(`เพิ่มดันเจี้ยน "${newDungeonName}" สำเร็จ`);
    setNewDungeonName("");
    setEditingTemplateId(newTemplate.id);
  };

  const handleDeleteDungeonTemplate = async (id: string) => {
    const tmpl = dungeonTemplates.find((t) => t.id === id);
    if (!tmpl) return;
    if (!confirm(`ยืนยันลบดันเจี้ยน "${tmpl.name}" ออกจากระบบ?`)) return;
    const updated = dungeonTemplates.filter((t) => t.id !== id);
    await saveDungeonTemplates(updated);
    await addLog("ลบดันเจี้ยน", tmpl.name, "ระบบ");
    notify(`ลบดันเจี้ยน "${tmpl.name}" แล้ว`);
    if (editingTemplateId === id) setEditingTemplateId(null);
  };

  const handleAddDifficulty = async (templateId: string) => {
    if (!newDiffName.trim()) { notify("กรุณากรอกชื่อความยาก"); return; }
    if (!newTiers.some((t) => t.label.trim())) { notify("กรุณากรอก Tier อย่างน้อย 1 ชั้น"); return; }
    const updated = dungeonTemplates.map((t) => {
      if (t.id !== templateId) return t;
      return {
        ...t,
        difficulties: [
          ...t.difficulties,
          {
            name: newDiffName.trim(),
            tiers: newTiers.filter((ti) => ti.label.trim()).map((ti) => ({ label: ti.label.trim(), price: 0 })),
          },
        ],
      };
    });
    await saveDungeonTemplates(updated);
    const tmpl = dungeonTemplates.find((t) => t.id === templateId);
    await addLog("เพิ่มความยาก", `${tmpl?.name} · ${newDiffName}`, "ระบบ");
    notify(`เพิ่มความยาก "${newDiffName}" สำเร็จ`);
    setNewDiffName("");
    setNewTiers([{ label: "", price: 0 }]);
  };

  const handleDeleteDifficulty = async (templateId: string, diffName: string) => {
    if (!confirm(`ยืนยันลบความยาก "${diffName}"?`)) return;
    const updated = dungeonTemplates.map((t) => {
      if (t.id !== templateId) return t;
      return { ...t, difficulties: t.difficulties.filter((d) => d.name !== diffName) };
    });
    await saveDungeonTemplates(updated);
    notify(`ลบความยาก "${diffName}" แล้ว`);
  };

  const handleSaveDiffEdit = async (templateId: string) => {
    const updated = dungeonTemplates.map((tmpl) => {
      if (tmpl.id !== templateId) return tmpl;
      return {
        ...tmpl,
        difficulties: tmpl.difficulties.map((diff) => {
          if (`${templateId}_${diff.name}` !== editingDiffKey) return diff;
          return {
            name: editDiffNameVal.trim() || diff.name,
            tiers: editDiffTiers.filter((t) => t.label.trim()).map((t) => ({ label: t.label.trim(), price: 0 })),
          };
        }),
      };
    });
    await saveDungeonTemplates(updated);
    setEditingDiffKey(null);
    notify("บันทึกการแก้ไขความยากเรียบร้อย");
  };

  const handleSaveDungeonName = async (tmplId: string) => {
    const updated = dungeonTemplates.map((tmpl) => {
      if (tmpl.id !== tmplId) return tmpl;
      return { ...tmpl, name: editDungeonNameVal.trim() || tmpl.name };
    });
    await saveDungeonTemplates(updated);
    setEditingDungeonId(null);
    notify("บันทึกชื่อดันเจี้ยนเรียบร้อย");
  };

  const handleSaveGeneralSettings = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const payload: any = {
        commissionRate,
        defaultCarryCount,
      };
      if (tempAdminPass.trim()) {
        payload.adminPass = tempAdminPass.trim();
        localStorage.setItem("47manage_admin_pass", tempAdminPass.trim());
        setAdminPass(tempAdminPass.trim());
      }
      await setDoc(doc(db, "settings", "general"), payload, { merge: true });
      await addLog("อัปเดตการตั้งค่าระบบ", `คอมมิชชั่น ${commissionRate}%, คนแบก ${defaultCarryCount} คน`, "ระบบ");
      notify("บันทึกการตั้งค่าระบบเรียบร้อยแล้ว");
      setTempAdminPass("");
    } catch (err: any) {
      alert("เกิดข้อผิดพลาด: " + err.message);
    }
  };

  const handleOpenCutoffModal = () => {
    if (currentCycleName) {
      setCutoffNote(currentCycleName);
    } else if (currentCycleRows.length > 0) {
      const dates = currentCycleRows.map((r) => r.date).filter(Boolean);
      const uniqueDates = Array.from(new Set(dates));
      if (uniqueDates.length === 1) {
        setCutoffNote(`รอบ ${uniqueDates[0]}`);
      } else if (uniqueDates.length > 1) {
        setCutoffNote(`รอบ ${uniqueDates[uniqueDates.length - 1]} - ${uniqueDates[0]}`);
      } else {
        setCutoffNote(`รอบ ${getNowDateStr()}`);
      }
    } else {
      setCutoffNote(`รอบ ${getNowDateStr()}`);
    }
    setNewCycleNameInput("");
    setShowCutoffModal(true);
  };

  const handleOpenEditCycle = (id: string, initialName: string) => {
    setEditingCycle({ id, name: initialName });
    setEditCycleNameVal(initialName);
  };

  const handleSaveCycleNameEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!editingCycle) return;
    const trimmed = editCycleNameVal.trim();
    try {
      if (editingCycle.id === "current") {
        await setDoc(doc(db, "settings", "cycle"), {
          currentCycleName: trimmed,
        }, { merge: true });
        setCurrentCycleName(trimmed);
        notify("แก้ไขชื่อรอบปัจจุบันเรียบร้อยแล้ว");
      } else {
        const updatedHistory = cycleHistory.map((c) => {
          if (c.id === editingCycle.id) {
            return { ...c, note: trimmed || undefined };
          }
          return c;
        });
        await setDoc(doc(db, "settings", "cycle"), {
          history: updatedHistory,
        }, { merge: true });
        setCycleHistory(updatedHistory);
        notify("แก้ไขชื่อรอบเก่าเรียบร้อยแล้ว");
      }
      await addLog("แก้ไขชื่อรอบ", `เปลี่ยนชื่อรอบเป็น "${trimmed || "-"}"`, username || "Admin");
      setEditingCycle(null);
    } catch (err: any) {
      alert("เกิดข้อผิดพลาดในการบันทึกชื่อรอบ: " + err.message);
    }
  };

  const handleConfirmCutoff = async () => {
    try {
      const now = Date.now();
      const totalSale = currentCycleRows.reduce((s, r) => s + r.sale, 0);
      const totalWage = weeklySummary.reduce((s, p) => s + p.wage, 0);
      const totalCom = weeklySummary.reduce((s, p) => s + p.com, 0);
      const oldNote = cutoffNote.trim() || undefined;
      const newName = newCycleNameInput.trim() || "";

      const newCutoff: CycleCutoff = {
        id: genId(),
        cutoffAt: new Date().toISOString(),
        cutoffTimestamp: now,
        cutoffBy: username || "Admin",
        note: oldNote,
        totalSale,
        totalWage,
        totalCom,
        totalRuns: currentCycleRows.length,
        playerCount: weeklySummary.length,
      };

      const updatedHistory = [newCutoff, ...(cycleHistory || [])].slice(0, 50);
      await setDoc(doc(db, "settings", "cycle"), {
        lastCutoffTime: now,
        lastCutoffDateStr: new Date().toLocaleString("th-TH"),
        currentCycleName: newName,
        history: updatedHistory,
      }, { merge: true });

      setLastCutoffTime(now);
      setCurrentCycleName(newName);
      setCycleHistory(updatedHistory);
      setCycleViewMode("current");
      setShowCutoffModal(false);

      await addLog(
        "ตัดรอบสัปดาห์",
        `ตัดรอบสำเร็จ: รอบเก่า "${oldNote || "-"}" (${currentCycleRows.length} รอบ) · เริ่มรอบใหม่ "${newName || "สัปดาห์ปัจจุบัน"}"`,
        username || "Admin"
      );
      notify("ตัดรอบและเริ่มต้นสัปดาห์ใหม่เรียบร้อยแล้ว!");
    } catch (err: any) {
      alert("เกิดข้อผิดพลาดในการตัดรอบ: " + err.message);
    }
  };

  const handleUndoCutoff = async () => {
    if (cycleHistory.length === 0) return;
    const lastCut = cycleHistory[0];
    const cutDateStr = new Date(lastCut.cutoffTimestamp).toLocaleString("th-TH", { day: "numeric", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit" });
    if (!confirm(`ยืนยันยกเลิกการตัดรอบล่าสุด (${cutDateStr} น.) ใช่หรือไม่?\nข้อมูลยอดจะกลับมารวมกับรอบเดิม`)) return;

    const remainingHistory = cycleHistory.slice(1);
    const newLastCutoff = remainingHistory.length > 0 ? remainingHistory[0].cutoffTimestamp : null;
    const restoredName = lastCut.note || "";

    try {
      await setDoc(doc(db, "settings", "cycle"), {
        lastCutoffTime: newLastCutoff,
        lastCutoffDateStr: newLastCutoff ? new Date(newLastCutoff).toLocaleString("th-TH") : null,
        currentCycleName: restoredName,
        history: remainingHistory,
      }, { merge: true });

      setLastCutoffTime(newLastCutoff);
      setCurrentCycleName(restoredName);
      setCycleHistory(remainingHistory);
      setCycleViewMode("current");

      await addLog("ยกเลิกการตัดรอบ", `ยกเลิกการตัดรอบล่าสุด สำเร็จ`, username || "Admin");
      notify("ยกเลิกการตัดรอบล่าสุดเรียบร้อยแล้ว ยอดกลับมารวมตามเดิม");
    } catch (err: any) {
      alert("เกิดข้อผิดพลาด: " + err.message);
    }
  };

  // Shared table row renderer
  const renderTableRow = (row: PaymentRow, showManage: boolean) => {
    const isSplit = isRowActuallySplit(row);
    const carryCount = row.players.length || defaultCarryCount;
    // In unified carry ("แบกพร้อมกัน"), divide total pool equally among all players
    const equalWage = carryCount > 0 ? (row.sale * (1 - commissionRate / 100)) / carryCount : 0;
    const perPlayer = isSplit
      ? (row.players.length > 0
          ? row.players.reduce((sum, pid) => sum + getPlayerWageForRun(row, pid, commissionRate, defaultCarryCount, memberList), 0) / row.players.length
          : equalWage)
      : equalWage;
    const isMaya = Boolean(row.dungeon?.toLowerCase().includes("maya"));
    const cleanTier = isMaya ? row.tier.replace(/ชั้น\s*/gi, "") : row.tier;
    const cleanDiff = isMaya ? "" : row.difficulty;
    const diffLabel = [cleanDiff, cleanTier].filter(Boolean).join(" · ");
    return (
      <tr key={row.id}>
        <td>
          <strong>{row.date}</strong>
          <small>{row.time} น.</small>
        </td>
        <td>
          <span className="dungeon-name">{row.dungeon}</span>
          {diffLabel && <small style={{ color: "#6080a8" }}>{diffLabel}</small>}
        </td>
        <td><strong>{row.ctm}</strong></td>
        <td>{row.detail}</td>
        <td className="money">฿{row.sale.toLocaleString()}</td>
        <td className="commission">
          {row.commissionTo && row.commissionTo !== "-" ? (
            <>-฿{formatMoney((row.sale * commissionRate) / 100)} <small>({row.commissionTo})</small></>
          ) : (
            <span style={{ color: "#94a3b8" }}>-</span>
          )}
        </td>
        <td className="players-cell">
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <button className="player-names" onClick={() => setSelectedRow(row)}>
              {row.players.map((id) => memberList.find((p) => p.id === id)?.name || id).join(", ") || "-"}
            </button>
            {isSplit && (
              <span
                style={{
                  fontSize: "10px",
                  background: "#fef3c7",
                  color: "#92400e",
                  padding: "1px 5px",
                  borderRadius: "4px",
                  fontWeight: 700,
                  border: "1px solid #fde68a",
                  whiteSpace: "nowrap"
                }}
              >
                แยกชั้น
              </span>
            )}
          </div>
        </td>
        <td className="payout">
          {isSplit ? (
            <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "2px" }}>
              <span style={{ fontSize: "12px", color: "#166534", fontWeight: 700 }}>
                ตามชั้น
              </span>
              <button
                type="button"
                onClick={() => setSelectedRow(row)}
                style={{
                  fontSize: "10px",
                  color: "#1d4ed8",
                  background: "#eff6ff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "4px",
                  padding: "1px 6px",
                  cursor: "pointer",
                  whiteSpace: "nowrap"
                }}
              >
                ดูยอดรายคน
              </button>
            </div>
          ) : (
            `฿${formatMoney(perPlayer)}`
          )}
        </td>
        <td>
          {row.slip ? (
            <button type="button" onClick={() => setViewSlipUrl(row.slip!)} style={{ color: "#176bca", fontWeight: 700, fontSize: "12px", textDecoration: "underline" }}>
              ดูสลิป
            </button>
          ) : <span style={{ color: "#ccc" }}>-</span>}
        </td>
        {showManage && (
          <td>
            <button className="more-button" onClick={() => openEdit(row)} title="แก้ไข" style={{ fontSize: "16px", lineHeight: 1 }}>⋮</button>
          </td>
        )}
      </tr>
    );
  };

  return (
    <div className={`app-shell ${sidebarOpen ? "" : "sidebar-collapsed"}`}>
      {/* ======================== SIDEBAR ======================== */}
      <aside className="sidebar">
        <div className="side-brand">
          <img src={logoUrl} alt="47Revenge Logo" className="brand-logo-img" />
          {sidebarOpen && <div><strong>47REVENGE</strong><small>Reward Management</small></div>}
        </div>

        <button
          className="sidebar-toggle"
          onClick={() => setSidebarOpen(!sidebarOpen)}
          title={sidebarOpen ? "หุบเมนู" : "ขยายเมนู"}
        >
          {sidebarOpen ? icons.x : icons.menu}
        </button>

        <nav>
          {sidebarOpen && <span className="nav-label">เมนูหลัก</span>}
          <button className={`nav-item ${page === "overview" ? "active" : ""}`} onClick={() => setPage("overview")} title="ภาพรวม">
            {icons.grid}{sidebarOpen && <span>ภาพรวม</span>}
          </button>
          <button className={`nav-item ${page === "payments" ? "active" : ""}`} onClick={() => setPage("payments")} title="รายการค่าตอบแทน">
            {icons.table}{sidebarOpen && <span>รายการค่าตอบแทน</span>}{sidebarOpen && <b>{rows.length}</b>}
          </button>
          <button className={`nav-item ${page === "members" ? "active" : ""}`} onClick={() => setPage("members")} title="สมาชิกทีม">
            {icons.users}{sidebarOpen && <span>สมาชิกทีม</span>}{sidebarOpen && <b>{memberList.length}</b>}
          </button>
          <button className={`nav-item ${page === "reports" ? "active" : ""}`} onClick={() => setPage("reports")} title="รายงานสรุป">
            {icons.chart}{sidebarOpen && <span>รายงานสรุป</span>}
          </button>
          <button className={`nav-item ${page === "logs" ? "active" : ""}`} onClick={() => setPage("logs")} title="Log History">
            {icons.history}{sidebarOpen && <span>Log History</span>}
          </button>

          {role === "admin" && (
            <>
              {sidebarOpen && <span className="nav-label second">ผู้ดูแลระบบ</span>}
              <button className={`nav-item ${page === "settings" ? "active" : ""}`} onClick={() => setPage("settings")} title="ตั้งค่าระบบ">
                {icons.settings}{sidebarOpen && <span>ตั้งค่าระบบ</span>}
              </button>
            </>
          )}
        </nav>

        {sidebarOpen && (
          <div className="commission-rule">
            <span>กติกาการแบ่งเงิน</span>
            <strong>หักค่าคอมมิชชั่น {commissionRate}%</strong>
            <p>ยอดคงเหลือแบ่งเท่ากัน {defaultCarryCount} คนแบกในแต่ละรอบ</p>
          </div>
        )}

        <div className="profile">
          <div className="profile-avatar">{role === "admin" ? (username ? username.slice(0, 2).toUpperCase() : "AD") : "GU"}</div>
          {sidebarOpen && (
            <div className="profile-info">
              <strong>{role === "admin" ? username : "ผู้เยี่ยมชม"}</strong>
              <small style={{ color: role === "admin" ? "#176bca" : "#64748b" }}>
                {role === "admin" ? "ผู้ดูแลระบบ" : "สมาชิก (ดูอย่างเดียว)"}
              </small>
            </div>
          )}
          {role === "admin" ? (
            <button className="profile-logout-btn" onClick={onLogout} title="ออกจากระบบ Admin (กลับสู่โหมดผู้เยี่ยมชม)">
              {icons.logout}
            </button>
          ) : (
            <button
              type="button"
              className="primary-button"
              onClick={onOpenAdminLogin}
              style={{
                height: "28px",
                fontSize: "11px",
                padding: sidebarOpen ? "0 8px" : "0 4px",
                whiteSpace: "nowrap",
                marginLeft: "auto"
              }}
              title="เข้าสู่ระบบ Admin"
            >
              {sidebarOpen ? "ล็อกอิน Admin" : "Admin"}
            </button>
          )}
        </div>
      </aside>

      {/* ======================== MAIN CONTENT ======================== */}
      <main className="dashboard">
        <header className="topbar">
          <div>
            <p>{new Date().toLocaleDateString("th-TH", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</p>
            <h1>{pageTitles[page][0]}</h1>
            <small className="page-subtitle">{pageTitles[page][1]}</small>
          </div>
          <div className="header-actions">
            {role === "member" && (
              <button
                type="button"
                className="outline-button"
                onClick={onOpenAdminLogin}
                style={{
                  height: "36px",
                  fontSize: "12px",
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  borderColor: "#176bca",
                  color: "#176bca",
                  background: "#edf5fd",
                  fontWeight: 600,
                  cursor: "pointer"
                }}
              >
                เข้าสู่ระบบ Admin
              </button>
            )}
            {(page === "overview" || page === "payments") && role === "admin" && (
              <button className="primary-button" onClick={openAdd}>
                {icons.plus} เพิ่มรอบดันเจี้ยน
              </button>
            )}
          </div>
        </header>

        {/* ======================== PAGE: OVERVIEW ======================== */}
        {page === "overview" && (
          <>
            <section className="stats-grid">
              <article className="stat-card main-stat">
                <div className="stat-icon">{icons.coin}</div>
                <span>ยอดรวมทั้งหมด</span>
                <strong>฿{total.toLocaleString()}</strong>
                <small>จาก {filteredRows.length} รอบในระบบ</small>
                <div className="sparkline"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>
              </article>
              <article className="stat-card">
                <span>ค่าคอมมิชชั่น <em>{commissionRate}%</em></span>
                <strong>฿{commission.toLocaleString()}</strong>
                <small>รวมคนหาลูกค้าทั้งหมด</small>
              </article>
              <article className="stat-card">
                <span>กองกลางค่าแรง</span>
                <strong className="green">฿{payout.toLocaleString()}</strong>
                <small>แบ่งให้ทีมงานแบก</small>
              </article>
              <article className="stat-card">
                <span>สมาชิกที่ร่วมลง</span>
                <strong>{activePlayerIds.size} <i>คน</i></strong>
                <div className="avatar-row">
                  {[...activePlayerIds].slice(0, 7).map((id) => (
                    <PlayerAvatar key={id} player={memberList.find((p) => p.id === id)} small />
                  ))}
                </div>
              </article>
            </section>

            {/* Overview Recent Table */}
            <section className="content-card">
              <div className="table-heading">
                <div>
                  <h2>รอบดันเจี้ยนล่าสุด</h2>
                  <p>รายการรอบและค่าตอบแทนที่อัปเดตแบบ Realtime</p>
                </div>
                <div className="filters">
                  <label>
                    {icons.filter}
                    <select value={selectedDungeonFilter} onChange={(e) => setSelectedDungeonFilter(e.target.value)}>
                      <option value="ทั้งหมด">ทุกดันเจี้ยน</option>
                      {dungeonFilterOptions.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                    </select>
                  </label>
                  <input
                    type="date"
                    value={filterDateFrom}
                    onChange={(e) => setFilterDateFrom(e.target.value)}
                    title="วันที่เริ่มต้น"
                    style={{ height: "35px", border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 8px", fontSize: "12px" }}
                  />
                  <span style={{ color: "#aaa", fontSize: "12px" }}>–</span>
                  <input
                    type="date"
                    value={filterDateTo}
                    onChange={(e) => setFilterDateTo(e.target.value)}
                    title="วันที่สิ้นสุด"
                    style={{ height: "35px", border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 8px", fontSize: "12px" }}
                  />
                  {(filterDateFrom || filterDateTo) && (
                    <button type="button" onClick={() => { setFilterDateFrom(""); setFilterDateTo(""); }} style={{ border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 8px", height: "35px", fontSize: "11px", background: "#f8fafc", cursor: "pointer", color: "#64748b" }}>ล้างวันที่</button>
                  )}
                </div>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>วันที่ / เวลา</th>
                      <th>ดันเจี้ยน · ความยาก · Tier</th>
                      <th>ลูกค้า (CTM)</th>
                      <th>รายละเอียด</th>
                      <th>ยอดขาย</th>
                      <th>คอม {commissionRate}%</th>
                      <th>ทีมแบก</th>
                      <th>ยอดแบ่ง / คน</th>
                      <th>สลิป</th>
                      {role === "admin" && <th>จัดการ</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRows.length === 0 ? (
                      <tr>
                        <td colSpan={role === "admin" ? 10 : 9} style={{ textAlign: "center", padding: "35px", color: "#888" }}>
                          ยังไม่มีรายการรอบในเงื่อนไขที่เลือก
                        </td>
                      </tr>
                    ) : (
                      filteredRows.slice(0, 10).map((row) => renderTableRow(row, role === "admin"))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* ===== WEEKLY INCOME SUMMARY ===== */}
            <section className="content-card">
              <div className="table-heading" style={{ flexWrap: "wrap", gap: "10px" }}>
                <div>
                  <h2 style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <span>สรุปส่วนแบ่ง รายได้ผู้เล่น</span>
                    {cycleViewMode === "current" && (
                      <span style={{
                        fontSize: "12px",
                        fontWeight: 600,
                        padding: "2px 8px",
                        borderRadius: "12px",
                        background: "#e8f5e9",
                        color: "#166534",
                        border: "1px solid #bbf7d0"
                      }}>
                        {currentCycleName || "สัปดาห์ปัจจุบัน"}
                      </span>
                    )}
                    {cycleViewMode !== "current" && cycleViewMode !== "all" && (
                      <span style={{
                        fontSize: "12px",
                        fontWeight: 600,
                        padding: "2px 8px",
                        borderRadius: "12px",
                        background: "#fef3c7",
                        color: "#92400e",
                        border: "1px solid #fde68a"
                      }}>
                        ย้อนหลัง: {cycleHistory.find((c) => c.id === cycleViewMode)?.note || "รอบที่เลือก"}
                      </span>
                    )}
                    {cycleViewMode === "all" && (
                      <span style={{
                        fontSize: "12px",
                        fontWeight: 600,
                        padding: "2px 8px",
                        borderRadius: "12px",
                        background: "#eff6ff",
                        color: "#1e40af",
                        border: "1px solid #bfdbfe"
                      }}>
                        สะสมทั้งหมด (All Time)
                      </span>
                    )}
                  </h2>
                  <p style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", margin: "4px 0 0" }}>
                    <span>คำนวณจากค่าแรงหารเท่า + ค่าคอมมิชชั่น</span>
                    {lastCutoffTime && cycleViewMode === "current" && (
                      <span style={{ fontSize: "11px", color: "#64748b" }}>
                        · ตัดรอบล่าสุด: {new Date(lastCutoffTime).toLocaleString("th-TH", { day: "numeric", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit" })} น.
                      </span>
                    )}
                  </p>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  {/* Cycle Selector */}
                  <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px", fontWeight: 600 }}>
                    <span style={{ color: "#64748b" }}>เลือกรอบ:</span>
                    <select
                      value={cycleViewMode}
                      onChange={(e) => setCycleViewMode(e.target.value)}
                      style={{
                        height: "36px",
                        border: "1px solid #dce4ec",
                        borderRadius: "6px",
                        padding: "0 10px",
                        fontSize: "12px",
                        fontWeight: 600,
                        background: "#fff",
                        color: "#1e293b",
                        cursor: "pointer"
                      }}
                    >
                      <option value="current">
                        {currentCycleName
                          ? `${currentCycleName} (${currentCycleRows.length} รอบ)`
                          : `สัปดาห์ปัจจุบัน (${currentCycleRows.length} รอบ)`}
                      </option>
                      {cycleHistory.map((c) => {
                        const dateStr = new Date(c.cutoffTimestamp).toLocaleDateString("th-TH", { day: "numeric", month: "short" });
                        const label = c.note ? `${c.note} - ${c.totalRuns || 0} รอบ` : `รอบ ${dateStr} - ${c.totalRuns || 0} รอบ`;
                        return (
                          <option key={c.id} value={c.id}>
                            {label}
                          </option>
                        );
                      })}
                      <option value="all">สะสมทั้งหมด (All Time - {rows.length} รอบ)</option>
                    </select>
                  </label>
                  {role === "admin" && cycleViewMode !== "all" && (
                    <button
                      type="button"
                      onClick={() => {
                        if (cycleViewMode === "current") {
                          handleOpenEditCycle("current", currentCycleName || "สัปดาห์ปัจจุบัน");
                        } else {
                          const past = cycleHistory.find((c) => c.id === cycleViewMode);
                          if (past) {
                            const dateStr = new Date(past.cutoffTimestamp).toLocaleDateString("th-TH", { day: "numeric", month: "short" });
                            handleOpenEditCycle(past.id, past.note || `รอบ ${dateStr}`);
                          }
                        }
                      }}
                      style={{
                        height: "36px",
                        padding: "0 10px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#fff",
                        color: "#176bca",
                        fontWeight: 600,
                        fontSize: "12px",
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        gap: "4px"
                      }}
                      title="แก้ไขชื่อรอบนี้"
                    >
                      แก้ไขชื่อรอบ
                    </button>
                  )}
                  {role === "admin" && (
                    <button
                      type="button"
                      onClick={handleOpenCutoffModal}
                      style={{
                        height: "36px",
                        padding: "0 14px",
                        borderRadius: "6px",
                        border: "1px solid #16a34a",
                        background: "#16a34a",
                        color: "#fff",
                        fontWeight: 600,
                        fontSize: "12px",
                        cursor: "pointer",
                        display: "flex",
                        alignItems: "center",
                        gap: "6px",
                        boxShadow: "0 1px 3px rgba(22, 163, 74, 0.2)"
                      }}
                    >
                      {icons.refresh} ตัดรอบสัปดาห์ / เริ่มรอบใหม่
                    </button>
                  )}
                </div>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>อันดับ</th>
                      <th>ชื่อผู้เล่น</th>
                      <th>จำนวนรอบ</th>
                      <th>ค่าแรงหารเท่า</th>
                      <th>ค่าคอม {commissionRate}%</th>
                      <th>รายรับสุทธิรวม</th>
                    </tr>
                  </thead>
                  <tbody>
                    {weeklySummary.length === 0 ? (
                      <tr>
                        <td colSpan={6} style={{ textAlign: "center", padding: "35px", color: "#888" }}>
                          {cycleViewMode === "current"
                            ? "ยังไม่มีรายการลงดันเจี้ยนในรอบสัปดาห์นี้ (เริ่มต้นสัปดาห์ใหม่เรียบร้อยแล้ว)"
                            : "ไม่พบข้อมูลในรอบที่เลือก"}
                        </td>
                      </tr>
                    ) : (
                      weeklySummary.map((p, idx) => (
                        <tr key={p.id}>
                          <td><strong>{idx + 1}</strong></td>
                          <td>
                            <div className="name-cell">
                              <PlayerAvatar player={p} small />
                              <strong>{p.name}</strong>
                            </div>
                          </td>
                          <td>{p.rounds} รอบ</td>
                          <td style={{ color: "#27ae60", fontWeight: 700 }}>฿{formatMoney(p.wage)}</td>
                          <td style={{ color: "#176bca", fontWeight: 700 }}>฿{formatMoney(p.com)}</td>
                          <td className="money" style={{ fontSize: "14px" }}>฿{formatMoney(p.grand)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                  {weeklySummary.length > 0 && (
                    <tfoot>
                      <tr>
                        <td colSpan={3} style={{ fontWeight: 700, fontSize: "13px", color: "#172033" }}>รวมทั้งหมด</td>
                        <td style={{ color: "#27ae60", fontWeight: 700 }}>฿{formatMoney(weeklySummary.reduce((s, p) => s + p.wage, 0))}</td>
                        <td style={{ color: "#176bca", fontWeight: 700 }}>฿{formatMoney(weeklySummary.reduce((s, p) => s + p.com, 0))}</td>
                        <td className="money" style={{ fontSize: "14px" }}>฿{formatMoney(weeklySummary.reduce((s, p) => s + p.grand, 0))}</td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            </section>
          </>
        )}

        {/* ======================== PAGE: PAYMENTS ======================== */}
        {page === "payments" && (
          <section className="content-card">
            <div className="table-heading">
              <div>
                <h2>รายการค่าตอบแทนทั้งหมด ({filteredRows.length} รายการ)</h2>
                <p>บันทึกการลงดันเจี้ยน ส่วนแบ่ง และสลิปโอนเงิน</p>
              </div>
              <div className="filters">
                <label>
                  {icons.filter}
                  <select value={selectedDungeonFilter} onChange={(e) => setSelectedDungeonFilter(e.target.value)}>
                    <option value="ทั้งหมด">ทุกดันเจี้ยน</option>
                    {dungeonFilterOptions.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                  </select>
                </label>
                <input
                  type="date"
                  value={filterDateFrom}
                  onChange={(e) => setFilterDateFrom(e.target.value)}
                  title="วันที่เริ่มต้น"
                  style={{ height: "35px", border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 8px", fontSize: "12px" }}
                />
                <span style={{ color: "#aaa", fontSize: "12px" }}>–</span>
                <input
                  type="date"
                  value={filterDateTo}
                  onChange={(e) => setFilterDateTo(e.target.value)}
                  title="วันที่สิ้นสุด"
                  style={{ height: "35px", border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 8px", fontSize: "12px" }}
                />
                {(filterDateFrom || filterDateTo) && (
                  <button type="button" onClick={() => { setFilterDateFrom(""); setFilterDateTo(""); }} style={{ border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 8px", height: "35px", fontSize: "11px", background: "#f8fafc", cursor: "pointer", color: "#64748b" }}>ล้างวันที่</button>
                )}
              </div>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>วันที่ / เวลา</th>
                    <th>ดันเจี้ยน</th>
                    <th>ลูกค้า (CTM)</th>
                    <th>รายละเอียด</th>
                    <th>ยอดขาย</th>
                    <th>คอม {commissionRate}%</th>
                    <th>ทีมแบก</th>
                    <th>ยอดแบ่ง / คน</th>
                    <th>สลิป</th>
                    {role === "admin" && <th>จัดการ</th>}
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.length === 0 ? (
                    <tr>
                      <td colSpan={role === "admin" ? 10 : 9} style={{ textAlign: "center", padding: "35px", color: "#888" }}>
                        ไม่พบข้อมูลในเงื่อนไขที่เลือก
                      </td>
                    </tr>
                  ) : (
                    filteredRows.map((row) => renderTableRow(row, role === "admin"))
                  )}
                </tbody>
              </table>
            </div>
            <div className="table-footer">
              <span>แสดง {filteredRows.length} จาก {rows.length} รายการ</span>
            </div>
          </section>
        )}

        {/* ======================== PAGE: MEMBERS ======================== */}
        {page === "members" && (
          <section className="page-stack">
            <div className="toolbar-card">
              <label className="search-box">
                {icons.search}
                <input
                  value={memberSearch}
                  onChange={(e) => setMemberSearch(e.target.value)}
                  placeholder="ค้นหาชื่อสมาชิก..."
                />
              </label>
              <div className="toolbar-meta">
                <strong>{memberList.length}</strong>
                <span>สมาชิกทั้งหมด</span>
              </div>
              <div className="toolbar-meta">
                <strong>{activePlayerIds.size}</strong>
                <span>ร่วมลงดันเจี้ยน</span>
              </div>
              {role === "admin" && (
                <button
                  type="button"
                  className="primary-button"
                  style={{ marginLeft: "auto" }}
                  onClick={() => setShowMemberForm(true)}
                >
                  {icons.plus} เพิ่มสมาชิกใหม่
                </button>
              )}
            </div>

            <div className="member-cards">
              {memberList
                .filter((p) => p.name.toLowerCase().includes(memberSearch.toLowerCase()))
                .map((player) => {
                  const stats = weeklySummary.find((s) => s.id === player.id || isPlayerMatch(player, s.name));
                  const playerRunsCount = stats?.rounds || 0;
                  const income = stats?.wage || 0;
                  const comIncome = stats?.com || 0;

                  return (
                    <article className="member-card" key={player.id}>
                      <div className="member-card-head">
                        <span className="member-avatar" style={{ background: player.color }}>
                          {player.name.replace("K.", "").trim().slice(0, 1)}
                        </span>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", marginLeft: "auto" }}>
                          <span className="status-dot">พร้อมแบก</span>
                          {role === "admin" && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingPlayer(player);
                                  setEditPlayerNameVal(player.name);
                                }}
                                style={{
                                  border: 0,
                                  background: "#dbeafe",
                                  color: "#1d4ed8",
                                  borderRadius: "6px",
                                  width: "28px",
                                  height: "28px",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  cursor: "pointer",
                                  fontSize: "17px",
                                  fontWeight: "bold",
                                  lineHeight: 1
                                }}
                                title={`แก้ไขชื่อ ${player.name}`}
                              >
                                ⋮
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteMember(player)}
                                style={{
                                  border: 0,
                                  background: "#fee2e2",
                                  color: "#dc2626",
                                  borderRadius: "6px",
                                  width: "28px",
                                  height: "28px",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  cursor: "pointer",
                                  transition: "all 0.15s"
                                }}
                                title={`ลบสมาชิก ${player.name}`}
                              >
                                {icons.trash}
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                      <h3>{player.name}</h3>
                      <p>สมาชิกทีม 47Revenge</p>
                      <div className="member-metrics">
                        <div>
                          <span>รอบที่เล่น</span>
                          <strong>{playerRunsCount} รอบ</strong>
                        </div>
                        <div>
                          <span>ค่าแรง</span>
                          <strong style={{ color: "#27ae60" }}>฿{formatMoney(income)}</strong>
                        </div>
                        <div>
                          <span>ค่าคอม</span>
                          <strong style={{ color: "#176bca" }}>฿{formatMoney(comIncome)}</strong>
                        </div>
                        <div>
                          <span>รวมทั้งสิ้น</span>
                          <strong className="money">฿{formatMoney(income + comIncome)}</strong>
                        </div>
                      </div>
                      <button
                        className="outline-button"
                        onClick={() => {
                          setSelectedDungeonFilter("ทั้งหมด");
                          setDateFilter("");
                          setFilterDateFrom("");
                          setFilterDateTo("");
                          setPage("payments");
                          notify(`กำลังแสดงรายการทั้งหมด`);
                        }}
                      >
                        ดูรายการลงดันเจี้ยน
                      </button>
                    </article>
                  );
                })}
            </div>
          </section>
        )}

        {/* ======================== PAGE: REPORTS ======================== */}
        {page === "reports" && (
          <section className="page-stack">
            <div className="report-filter" style={{ flexWrap: "wrap", gap: "12px" }}>
              <div>
                <span className="eyebrow">รายงานสรุปผลงาน</span>
                <h2>ภาพรวมรายได้และส่วนแบ่งรายบุคคล</h2>
                <p style={{ margin: "4px 0 0", fontSize: "12px", color: "#64748b" }}>
                  กำลังแสดง: <strong style={{ color: "#176bca" }}>{reportDateLabel}</strong> ({reportRows.length} รอบ)
                </p>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginLeft: "auto" }}>
                {/* Quick date presets */}
                <div style={{ display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    onClick={() => {
                      setReportDateMode("range");
                      setReportDateFrom("");
                      setReportDateTo("");
                      setReportSingleDate("");
                    }}
                    style={{
                      height: "34px",
                      padding: "0 10px",
                      borderRadius: "5px",
                      border: "1px solid #dce4ec",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                      background: !(reportDateFrom || reportDateTo || reportSingleDate) ? "#176bca" : "#f8fafc",
                      color: !(reportDateFrom || reportDateTo || reportSingleDate) ? "#fff" : "#475569",
                    }}
                  >
                    ทั้งหมด
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const todayYmd = getLocalYmd();
                      setReportDateMode("single");
                      setReportSingleDate(todayYmd);
                      setReportDateFrom("");
                      setReportDateTo("");
                    }}
                    style={{
                      height: "34px",
                      padding: "0 10px",
                      borderRadius: "5px",
                      border: "1px solid #dce4ec",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                      background: reportDateMode === "single" && reportSingleDate === getLocalYmd() ? "#176bca" : "#f8fafc",
                      color: reportDateMode === "single" && reportSingleDate === getLocalYmd() ? "#fff" : "#475569",
                    }}
                  >
                    วันนี้
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const now = new Date();
                      const past = new Date(now);
                      past.setDate(now.getDate() - 6);
                      setReportDateMode("range");
                      setReportDateFrom(getLocalYmd(past));
                      setReportDateTo(getLocalYmd(now));
                      setReportSingleDate("");
                    }}
                    style={{
                      height: "34px",
                      padding: "0 10px",
                      borderRadius: "5px",
                      border: "1px solid #dce4ec",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                      background: "#f8fafc",
                      color: "#475569",
                    }}
                  >
                    7 วันล่าสุด
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const now = new Date();
                      const first = new Date(now.getFullYear(), now.getMonth(), 1);
                      setReportDateMode("range");
                      setReportDateFrom(getLocalYmd(first));
                      setReportDateTo(getLocalYmd(now));
                      setReportSingleDate("");
                    }}
                    style={{
                      height: "34px",
                      padding: "0 10px",
                      borderRadius: "5px",
                      border: "1px solid #dce4ec",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                      background: "#f8fafc",
                      color: "#475569",
                    }}
                  >
                    เดือนนี้
                  </button>
                </div>

                {/* Filter mode selector & date inputs */}
                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", background: "#f8fafc", padding: "4px 8px", borderRadius: "6px", border: "1px solid #dce4ec" }}>
                  <span style={{ color: "#64748b", display: "flex", alignItems: "center" }}>{icons.calendar}</span>
                  <select
                    value={reportDateMode}
                    onChange={(e) => setReportDateMode(e.target.value as "range" | "single")}
                    style={{
                      height: "30px",
                      border: "1px solid #dce4ec",
                      borderRadius: "5px",
                      padding: "0 8px",
                      fontSize: "12px",
                      fontWeight: 600,
                      background: "#fff",
                      color: "#1e293b",
                      cursor: "pointer"
                    }}
                  >
                    <option value="range">ช่วงวันที่ (ตั้งแต่–ถึง)</option>
                    <option value="single">เลือกวันเดียว</option>
                  </select>

                  {reportDateMode === "range" ? (
                    <>
                      <input
                        type="date"
                        value={reportDateFrom}
                        onChange={(e) => setReportDateFrom(e.target.value)}
                        title="ตั้งแต่วันที่"
                        style={{ height: "30px", border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 8px", fontSize: "12px", background: "#fff" }}
                      />
                      <span style={{ color: "#94a3b8", fontSize: "12px" }}>–</span>
                      <input
                        type="date"
                        value={reportDateTo}
                        onChange={(e) => setReportDateTo(e.target.value)}
                        title="ถึงวันที่"
                        style={{ height: "30px", border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 8px", fontSize: "12px", background: "#fff" }}
                      />
                    </>
                  ) : (
                    <input
                      type="date"
                      value={reportSingleDate}
                      onChange={(e) => setReportSingleDate(e.target.value)}
                      title="เลือกวันที่ต้องการดู"
                      style={{ height: "30px", border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 8px", fontSize: "12px", background: "#fff" }}
                    />
                  )}

                  {(reportDateFrom || reportDateTo || reportSingleDate) && (
                    <button
                      type="button"
                      onClick={() => {
                        setReportDateFrom("");
                        setReportDateTo("");
                        setReportSingleDate("");
                      }}
                      style={{ border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 8px", height: "30px", fontSize: "11px", background: "#fff", cursor: "pointer", color: "#dc2626", fontWeight: 600 }}
                    >
                      ล้างวันที่
                    </button>
                  )}
                </div>

                <button
                  className="primary-button"
                  onClick={() => {
                    let csv = "\uFEFFวันที่,เวลา,ดันเจี้ยน,ระดับ,Tier,ลูกค้า,ยอดขาย,ค่าคอม,ทีมแบก\n";
                    reportRows.forEach((r) => {
                      const playerNames = r.players.map((pid) => memberList.find((m) => m.id === pid)?.name || pid).join("; ");
                      csv += `"${r.date}","${r.time}","${r.dungeon}","${r.difficulty}","${r.tier}","${r.ctm}",${r.sale},${(r.sale * commissionRate) / 100},"${playerNames}"\n`;
                    });
                    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = url;
                    const suffix = reportDateMode === "single" && reportSingleDate
                      ? reportSingleDate
                      : (reportDateFrom || reportDateTo)
                        ? `${reportDateFrom || "start"}-to-${reportDateTo || "now"}`
                        : new Date().toISOString().slice(0, 10);
                    a.download = `47manage-report-${suffix}.csv`;
                    a.click();
                    URL.revokeObjectURL(url);
                    notify(`ดาวน์โหลดไฟล์ CSV (${reportRows.length} รอบ) เรียบร้อยแล้ว`);
                  }}
                >
                  {icons.download} ส่งออก CSV
                </button>
              </div>
            </div>

            <div className="report-layout">
              <article className="report-card chart-card">
                <div className="card-title">
                  <div>
                    <h3>{reportDateFrom || reportDateTo || reportSingleDate ? "ยอดรวมตามวันที่เลือก" : "ยอดรวมสะสมในระบบ"}</h3>
                    <p>สรุปการลงดันเจี้ยน {reportRows.length} รอบ ({reportDateLabel})</p>
                  </div>
                  <strong>฿{reportTotal.toLocaleString()}</strong>
                </div>
                <div className="bar-chart">
                  {(() => {
                    const topMembers = reportSummary.slice(0, 7);
                    if (topMembers.length === 0) {
                      return (
                        <div style={{ width: "100%", height: "100%", justifyContent: "center", color: "#94a3b8", fontSize: "12px" }}>
                          ไม่มีข้อมูลในช่วงวันที่ที่เลือก
                        </div>
                      );
                    }
                    const maxGrand = Math.max(...topMembers.map((m) => m.grand), 1);
                    return topMembers.map((p) => {
                      const barH = p.grand > 0 ? Math.max(22, Math.round((p.grand / maxGrand) * 145)) : 16;
                      return (
                        <div key={p.id} title={`${p.name}: สุทธิ ฿${formatMoney(p.grand)} (ค่าแรง ฿${formatMoney(p.wage)} / คอม ฿${formatMoney(p.com)})`}>
                          <span style={{ height: `${barH}px`, background: p.color }}></span>
                          <small>{p.name.replace(/^K\./i, "").slice(0, 6)}</small>
                        </div>
                      );
                    });
                  })()}
                </div>
              </article>

              <article className="report-card">
                <div className="card-title">
                  <div>
                    <h3>สัดส่วนรายได้</h3>
                    <p>การแบ่งยอดขาย {commissionRate}% คอมมิชชั่น ({reportDateLabel})</p>
                  </div>
                </div>
                <div className="donut-wrap">
                  <div
                    className="donut"
                    style={{
                      background: `radial-gradient(circle, white 50%, transparent 51%), conic-gradient(#2377cb 0 ${100 - commissionRate}%, #a9d1f4 ${100 - commissionRate}%)`
                    }}
                  >
                    <strong>{100 - commissionRate}%</strong>
                    <span>ค่าแรงทีม</span>
                  </div>
                  <div className="legend">
                    <span><i className="blue"></i> กองกลางค่าแรง <b>฿{formatMoney(reportPayout)}</b></span>
                    <span><i className="light"></i> ค่าคอม {commissionRate}% <b>฿{formatMoney(reportCommission)}</b></span>
                  </div>
                </div>
              </article>
            </div>

            {/* Detailed Member Ranked Table */}
            <div className="content-card">
              <div className="table-heading" style={{ flexWrap: "wrap", gap: "8px" }}>
                <div>
                  <h2>อันดับรายรับสุทธิสมาชิก</h2>
                  <p>คำนวณจากค่าแรงที่หารเท่า + ค่าคอมมิชชั่น {commissionRate}% ({reportDateLabel})</p>
                </div>
                <div style={{ fontSize: "12px", color: "#475569", background: "#f8fafc", padding: "6px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                  ยอดขายรวม <strong style={{ color: "#176bca" }}>฿{formatMoney(reportTotal)}</strong> · <strong>{reportRows.length} รอบ</strong>
                </div>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>อันดับ</th>
                      <th>ชื่อสมาชิก</th>
                      <th>จำนวนรอบ</th>
                      <th>ค่าแรงหารเท่า</th>
                      <th>ค่าคอม {commissionRate}%</th>
                      <th>รายรับสุทธิ</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reportSummary.length === 0 ? (
                      <tr>
                        <td colSpan={6} style={{ textAlign: "center", padding: "32px", color: "#94a3b8" }}>
                          ไม่พบข้อมูลการลงดันเจี้ยนในช่วงวันที่ที่เลือก
                        </td>
                      </tr>
                    ) : (
                      reportSummary.map((p, idx) => (
                        <tr key={p.id}>
                          <td><strong>{idx + 1}</strong></td>
                          <td>
                            <div className="name-cell">
                              <PlayerAvatar player={p} small />
                              <strong>{p.name}</strong>
                            </div>
                          </td>
                          <td>{p.rounds} รอบ</td>
                          <td style={{ color: "#27ae60", fontWeight: 700 }}>฿{formatMoney(p.wage)}</td>
                          <td style={{ color: "#176bca", fontWeight: 700 }}>฿{formatMoney(p.com)}</td>
                          <td className="money" style={{ fontSize: "14px" }}>฿{formatMoney(p.grand)}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                  {reportSummary.length > 0 && (
                    <tfoot>
                      <tr style={{ background: "#f8fafc", fontWeight: 700, borderTop: "2px solid #e2e8f0" }}>
                        <td colSpan={3} style={{ textAlign: "right", color: "#334155" }}>รวมทั้งหมด ({reportRows.length} รอบ)</td>
                        <td style={{ color: "#27ae60" }}>฿{formatMoney(reportSummary.reduce((s, p) => s + p.wage, 0))}</td>
                        <td style={{ color: "#176bca" }}>฿{formatMoney(reportSummary.reduce((s, p) => s + p.com, 0))}</td>
                        <td className="money" style={{ fontSize: "14px" }}>฿{formatMoney(reportSummary.reduce((s, p) => s + p.grand, 0))}</td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            </div>
          </section>
        )}

        {/* ======================== PAGE: LOGS ======================== */}
        {page === "logs" && (
          <section className="content-card">
            <div className="table-heading">
              <div>
                <h2>ประวัติการใช้งาน (Log History)</h2>
                <p>บันทึกการกระทำในระบบแบบ Realtime</p>
              </div>
              <div className="filters">
                <label>
                  {icons.filter}
                  <select value={logFilter} onChange={(e) => setLogFilter(e.target.value)}>
                    <option value="ทั้งหมด">ทุกประเภท</option>
                    <option value="สร้าง">สร้าง</option>
                    <option value="แก้ไข">แก้ไข</option>
                    <option value="ลบ">ลบ</option>
                    <option value="สมาชิก">สมาชิก</option>
                    <option value="ระบบ">ระบบ</option>
                  </select>
                </label>
              </div>
            </div>

            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>เวลา</th>
                    <th>ผู้ดำเนินการ</th>
                    <th>การกระทำ</th>
                    <th>เป้าหมาย</th>
                    <th>ประเภท</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.length === 0 ? (
                    <tr><td colSpan={5} style={{ textAlign: "center", padding: "30px", color: "#888" }}>ยังไม่มีประวัติการทำรายการ</td></tr>
                  ) : (
                    logs
                      .filter((l) => logFilter === "ทั้งหมด" || l.type === logFilter)
                      .map((l) => (
                        <tr key={l.id}>
                          <td><small>{l.time}</small></td>
                          <td><strong>{l.user}</strong></td>
                          <td>{l.action}</td>
                          <td><code className="log-target">{l.target}</code></td>
                          <td><span className={`type-badge type-${l.type}`}>{l.type}</span></td>
                        </tr>
                      ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* ======================== PAGE: SETTINGS (ADMIN ONLY) ======================== */}
        {page === "settings" && role === "admin" && (
          <section className="page-stack">
            <div className="settings-layout">
              {/* Card 1: Dungeon Template Management */}
              <div className="settings-card full">
                <div className="settings-title">
                  <div className="settings-icon">{icons.grid}</div>
                  <div>
                    <h2>จัดการดันเจี้ยน ความยาก และราคา</h2>
                    <p>สร้างดันเจี้ยน เพิ่มความยาก (NM/Hell/Infinite) และกำหนดราคาแต่ละ Tier</p>
                  </div>
                </div>

                {/* Add new dungeon */}
                <form onSubmit={handleAddDungeonTemplate} style={{ display: "flex", gap: "10px", margin: "16px 0", flexWrap: "wrap" }}>
                  <input
                    type="text"
                    placeholder="ชื่อดันเจี้ยนใหม่ (เช่น Apo, Maya95)"
                    required
                    value={newDungeonName}
                    onChange={(e) => setNewDungeonName(e.target.value)}
                    style={{ flex: 2, height: "38px", border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 12px", fontSize: "13px" }}
                  />
                  <button type="submit" className="primary-button" style={{ height: "38px" }}>
                    + เพิ่มดันเจี้ยนใหม่
                  </button>
                </form>

                {/* Dungeon list */}
                <div className="dungeon-tree">
                  {dungeonTemplates.map((tmpl) => (
                    <div key={tmpl.id} className="dungeon-group">
                      {/* Header — editable dungeon name */}
                      <div className="dungeon-group-header" onClick={() => { if (editingDungeonId !== tmpl.id) setEditingTemplateId(editingTemplateId === tmpl.id ? null : tmpl.id); }}>
                        {editingDungeonId === tmpl.id ? (
                          <div style={{ display: "flex", gap: "6px", alignItems: "center", flex: 1 }} onClick={(e) => e.stopPropagation()}>
                            <input
                              type="text"
                              value={editDungeonNameVal}
                              onChange={(e) => setEditDungeonNameVal(e.target.value)}
                              style={{ flex: 1, height: "32px", border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 10px", fontSize: "13px" }}
                              autoFocus
                            />
                            <button type="button" className="primary-button" style={{ height: "32px", padding: "0 12px" }} onClick={() => handleSaveDungeonName(tmpl.id)}>บันทึก</button>
                            <button type="button" style={{ height: "32px", padding: "0 10px", border: "1px solid #ddd", borderRadius: "5px", background: "#fff", cursor: "pointer" }} onClick={() => setEditingDungeonId(null)}>ยกเลิก</button>
                          </div>
                        ) : (
                          <>
                            <span className="dungeon-group-name">{tmpl.name}</span>
                            <span className="dungeon-group-badge">{tmpl.difficulties.length} ความยาก</span>
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); setEditingDungeonId(tmpl.id); setEditDungeonNameVal(tmpl.name); }}
                              style={{ border: 0, background: "none", color: "#176bca", cursor: "pointer", marginLeft: "4px", fontSize: "16px", lineHeight: 1 }}
                              title="แก้ไขชื่อดันเจี้ยน"
                            >⋮</button>
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); handleDeleteDungeonTemplate(tmpl.id); }}
                              style={{ border: 0, background: "none", color: "#d9534f", cursor: "pointer", marginLeft: "4px" }}
                            >
                              {icons.trash}
                            </button>
                          </>
                        )}
                      </div>

                      {/* Difficulties list */}
                      {tmpl.difficulties.length > 0 && (
                        <div className="dungeon-difficulty-list">
                          {tmpl.difficulties.map((diff) => (
                            <div key={diff.name} className="dungeon-difficulty-row">
                              {editingDiffKey === `${tmpl.id}_${diff.name}` ? (
                                /* ---- EDIT MODE ---- */
                                <div style={{ flex: 1, padding: "10px", background: "#f8fafc", borderRadius: "8px", border: "1px solid #dce4ec" }}>
                                  <label style={{ display: "block", marginBottom: "8px", fontSize: "12px", fontWeight: 600 }}>
                                    ชื่อความยาก
                                    <input
                                      type="text"
                                      value={editDiffNameVal}
                                      onChange={(e) => setEditDiffNameVal(e.target.value)}
                                      style={{ display: "block", width: "100%", marginTop: "4px", height: "34px", border: "1px solid #dce4ec", borderRadius: "5px", padding: "0 10px", fontSize: "13px", boxSizing: "border-box" }}
                                    />
                                  </label>
                                  <strong style={{ fontSize: "12px", display: "block", margin: "10px 0 6px" }}>Tiers / ชั้น (เช่น 1, 2, 3 หรือ 1-5)</strong>
                                  {editDiffTiers.map((tier, idx) => (
                                    <div key={idx} className="tier-row">
                                      <input
                                        type="text"
                                        placeholder="ชั้น (เช่น 1, 2, 3 หรือ 1-5)"
                                        value={tier.label}
                                        onChange={(e) => { const t = [...editDiffTiers]; t[idx] = { ...t[idx], label: e.target.value }; setEditDiffTiers(t); }}
                                      />
                                      <button type="button" onClick={() => setEditDiffTiers(editDiffTiers.filter((_, i) => i !== idx))} style={{ border: 0, background: "none", color: "#bbb", cursor: "pointer" }}>✕</button>
                                    </div>
                                  ))}
                                  <button type="button" className="outline-button" style={{ marginTop: "6px", fontSize: "12px" }} onClick={() => setEditDiffTiers([...editDiffTiers, { label: "", price: 0 }])}>+ เพิ่ม Tier</button>
                                  <div style={{ display: "flex", gap: "8px", marginTop: "10px" }}>
                                    <button type="button" className="primary-button" onClick={() => handleSaveDiffEdit(tmpl.id)}>บันทึก</button>
                                    <button type="button" style={{ border: "1px solid #ddd", borderRadius: "4px", padding: "0 14px", height: "36px", background: "#fff", cursor: "pointer" }} onClick={() => setEditingDiffKey(null)}>ยกเลิก</button>
                                  </div>
                                </div>
                              ) : (
                                /* ---- VIEW MODE ---- */
                                <>
                                  <span className="diff-name">{diff.name || "ระดับเดียว"}</span>
                                  <div className="diff-tiers">
                                    {diff.tiers.map((tier) => {
                                      const isTmplMaya = tmpl.id.toLowerCase().includes("maya") || tmpl.name.toLowerCase().includes("maya");
                                      return (
                                        <span key={tier.label} className="diff-tier-chip">
                                          {isTmplMaya ? "" : "ชั้น "}{tier.label.replace(/^ชั้น\s*/i, "")}
                                        </span>
                                      );
                                    })}
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => { setEditingDiffKey(`${tmpl.id}_${diff.name}`); setEditDiffNameVal(diff.name); setEditDiffTiers([...diff.tiers]); }}
                                    style={{ border: 0, background: "none", color: "#176bca", cursor: "pointer", fontSize: "16px", lineHeight: 1 }}
                                    title="แก้ไขความยากนี้"
                                  >⋮</button>
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteDifficulty(tmpl.id, diff.name)}
                                    style={{ border: 0, background: "none", color: "#bbb", cursor: "pointer" }}
                                  >
                                    {icons.trash}
                                  </button>
                                </>
                              )}
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Add difficulty panel (expanded) */}
                      {editingTemplateId === tmpl.id && (
                        <div className="dungeon-add-panel">
                          <h4>+ เพิ่มความยากให้ {tmpl.name}</h4>
                          <label className="field">
                            <span>ชื่อความยาก (เช่น Nightmare, Hell, Infinite หรือปล่อยว่างถ้ามีระดับเดียว)</span>
                            <input
                              type="text"
                              value={newDiffName}
                              onChange={(e) => setNewDiffName(e.target.value)}
                              placeholder="เช่น Nightmare"
                            />
                          </label>
                          <strong style={{ fontSize: "12px", display: "block", margin: "10px 0 6px" }}>Tiers / ชั้น (เพิ่มหลายแถวได้)</strong>
                          {newTiers.map((tier, idx) => (
                            <div key={idx} className="tier-row">
                              <input
                                type="text"
                                placeholder="ชั้น (เช่น 1, 2, 3 หรือ 1-5)"
                                value={tier.label}
                                onChange={(e) => { const t = [...newTiers]; t[idx] = { ...t[idx], label: e.target.value }; setNewTiers(t); }}
                              />
                              <button
                                type="button"
                                onClick={() => setNewTiers(newTiers.filter((_, i) => i !== idx))}
                                style={{ border: 0, background: "none", color: "#bbb", cursor: "pointer" }}
                              >✕</button>
                            </div>
                          ))}
                          <button
                            type="button"
                            className="outline-button"
                            style={{ marginTop: "8px" }}
                            onClick={() => setNewTiers([...newTiers, { label: "", price: 0 }])}
                          >
                            + เพิ่ม Tier
                          </button>
                          <div style={{ display: "flex", gap: "8px", marginTop: "12px" }}>
                            <button
                              type="button"
                              onClick={() => setEditingTemplateId(null)}
                              style={{ border: "1px solid #ddd", borderRadius: "4px", padding: "0 14px", height: "36px", background: "#fff" }}
                            >ยกเลิก</button>
                            <button
                              type="button"
                              className="primary-button"
                              onClick={() => handleAddDifficulty(tmpl.id)}
                            >บันทึกความยาก</button>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                  {dungeonTemplates.length === 0 && (
                    <p style={{ color: "#aaa", textAlign: "center", padding: "20px" }}>ยังไม่มีดันเจี้ยน — เพิ่มดันเจี้ยนแรกด้านบน</p>
                  )}
                </div>
              </div>

              {/* Card 2: General System Settings */}
              <div className="settings-card">
                <div className="settings-title">
                  <div className="settings-icon">{icons.settings}</div>
                  <div>
                    <h2>ตั้งค่าระบบทั่วไป</h2>
                    <p>กำหนดจำนวนคนแบกและอัตราค่าคอมมิชชั่น</p>
                  </div>
                </div>

                <form onSubmit={handleSaveGeneralSettings} style={{ marginTop: "16px" }}>
                  <label className="setting-field">
                    <span>จำนวนคนแบกเริ่มต้น (ต่อ 1 รอบ)</span>
                    <div>
                      <input
                        type="number"
                        min="1"
                        max="12"
                        value={defaultCarryCount}
                        onChange={(e) => setDefaultCarryCount(Number(e.target.value))}
                      />
                      <b>คน</b>
                    </div>
                    <small>ระบบจะคำนวณค่าแรงหารเท่าตามจำนวนนี้ (ปกติ 4 คน)</small>
                  </label>

                  <label className="setting-field">
                    <span>อัตราค่าคอมมิชชั่นคนหาลูกค้า (%)</span>
                    <div>
                      <input
                        type="number"
                        min="0"
                        max="100"
                        value={commissionRate}
                        onChange={(e) => setCommissionRate(Number(e.target.value))}
                      />
                      <b>%</b>
                    </div>
                    <small>คิดจากยอดขายเต็มก่อนนำมาหักค่าแรง</small>
                  </label>

                  <label className="field" style={{ marginTop: "16px" }}>
                    <span>เปลี่ยนรหัสผ่านแอดมิน (ปล่อยว่างไว้ถ้าไม่ต้องการเปลี่ยน)</span>
                    <input
                      type="password"
                      placeholder="รหัสผ่านใหม่"
                      value={tempAdminPass}
                      onChange={(e) => setTempAdminPass(e.target.value)}
                    />
                  </label>

                  <button type="submit" className="primary-button" style={{ marginTop: "15px", width: "100%" }}>
                    บันทึกการตั้งค่าระบบ
                  </button>
                </form>
              </div>

              {/* Card 2.5: Weekly Cycle Management (Admin Only) */}
              <div className="settings-card full">
                <div className="settings-title">
                  <div className="settings-icon">{icons.history}</div>
                  <div>
                    <h2>จัดการรอบสัปดาห์ (Weekly Cycle)</h2>
                    <p>ตัดรอบรายได้ประจำสัปดาห์ เริ่มสัปดาห์ใหม่ และดูประวัติรอบย้อนหลัง</p>
                  </div>
                </div>

                <div style={{ display: "flex", gap: "12px", alignItems: "center", flexWrap: "wrap", margin: "16px 0", background: "#f8fafc", padding: "14px 16px", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
                  <div style={{ flex: 1, minWidth: "220px" }}>
                    <span style={{ fontSize: "12px", color: "#64748b", display: "block" }}>สถานะรอบปัจจุบัน</span>
                    <strong style={{ fontSize: "14px", color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
                      <span>{currentCycleName || "สัปดาห์ปัจจุบัน"}</span>
                      {role === "admin" && (
                        <button
                          type="button"
                          onClick={() => handleOpenEditCycle("current", currentCycleName || "สัปดาห์ปัจจุบัน")}
                          style={{
                            border: "1px solid #cbd5e1",
                            borderRadius: "4px",
                            padding: "1px 8px",
                            fontSize: "11px",
                            background: "#fff",
                            color: "#176bca",
                            cursor: "pointer",
                            fontWeight: 600
                          }}
                          title="แก้ไขชื่อรอบปัจจุบัน"
                        >
                          แก้ไขชื่อ
                        </button>
                      )}
                    </strong>
                    <small style={{ display: "block", color: "#64748b", marginTop: "2px" }}>
                      {lastCutoffTime
                        ? `ตัดรอบล่าสุด: ${new Date(lastCutoffTime).toLocaleString("th-TH")}`
                        : "รอบเริ่มต้น (ยังไม่เคยตัดรอบ)"}
                    </small>
                    <small style={{ display: "block", color: "#16a34a", fontWeight: 600, marginTop: "2px" }}>
                      มีรายการในสัปดาห์ปัจจุบัน {currentCycleRows.length} รอบ (จากทั้งหมด {rows.length} รอบ)
                    </small>
                  </div>
                  <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="primary-button"
                      onClick={handleOpenCutoffModal}
                      style={{ background: "#16a34a", borderColor: "#16a34a", display: "flex", alignItems: "center", gap: "6px" }}
                    >
                      {icons.refresh} ตัดรอบสัปดาห์ใหม่
                    </button>
                    {cycleHistory.length > 0 && (
                      <button
                        type="button"
                        onClick={handleUndoCutoff}
                        style={{ border: "1px solid #dce4ec", borderRadius: "6px", padding: "0 12px", height: "36px", background: "#fff", color: "#dc2626", fontWeight: 600, fontSize: "12px", cursor: "pointer" }}
                      >
                        ยกเลิกการตัดรอบล่าสุด
                      </button>
                    )}
                  </div>
                </div>

                {cycleHistory.length > 0 && (
                  <div>
                    <h4 style={{ fontSize: "13px", fontWeight: 700, margin: "16px 0 8px", color: "#334155" }}>ประวัติการตัดรอบที่ผ่านมา</h4>
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>วันที่ตัดรอบ</th>
                            <th>ชื่อรอบ / หมายเหตุ</th>
                            <th>จำนวนรอบ</th>
                            <th>ยอดขายรวม</th>
                            <th>ค่าแรงรวม</th>
                            <th>ค่าคอมรวม</th>
                            <th>ผู้ตัดรอบ</th>
                            {role === "admin" && <th>จัดการ</th>}
                          </tr>
                        </thead>
                        <tbody>
                          {cycleHistory.map((c) => (
                            <tr key={c.id}>
                              <td><strong>{new Date(c.cutoffTimestamp).toLocaleString("th-TH")}</strong></td>
                              <td>
                                <strong style={{ color: "#0f172a" }}>{c.note || "-"}</strong>
                              </td>
                              <td>{c.totalRuns} รอบ</td>
                              <td style={{ color: "#176bca", fontWeight: 600 }}>฿{formatMoney(c.totalSale)}</td>
                              <td style={{ color: "#27ae60", fontWeight: 600 }}>฿{formatMoney(c.totalWage)}</td>
                              <td>฿{formatMoney(c.totalCom)}</td>
                              <td><small>{c.cutoffBy}</small></td>
                              {role === "admin" && (
                                <td>
                                  <button
                                    type="button"
                                    onClick={() => handleOpenEditCycle(c.id, c.note || "")}
                                    style={{
                                      border: "1px solid #cbd5e1",
                                      borderRadius: "4px",
                                      padding: "3px 8px",
                                      fontSize: "11px",
                                      background: "#eff6ff",
                                      color: "#1d4ed8",
                                      cursor: "pointer",
                                      fontWeight: 600
                                    }}
                                    title="แก้ไขชื่อรอบนี้"
                                  >
                                    แก้ไขชื่อ
                                  </button>
                                </td>
                              )}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>

              {/* Card 3: Permissions Information */}
              <div className="settings-card">
                <div className="settings-title">
                  <div className="settings-icon">{icons.lock}</div>
                  <div>
                    <h2>ระดับสิทธิ์ในระบบ</h2>
                    <p>สิทธิ์การเข้าถึงสำหรับผู้ดูแลและสมาชิก</p>
                  </div>
                </div>

                <div className="permission-grid">
                  <div>
                    <strong>ผู้ดูแลระบบ (Admin)</strong>
                    <span>เพิ่ม/แก้ไข/ลบรอบดันเจี้ยน, จัดการสมาชิก, ตั้งค่าระบบ และส่งออกข้อมูล</span>
                  </div>
                  <div>
                    <strong>สมาชิก (Member)</strong>
                    <span>เข้าตรวจสอบตาราง ยอดเงิน รายได้สะสม สลิปการโอน และดูประวัติได้อย่างโปร่งใส (ดูอย่างเดียว)</span>
                  </div>
                </div>

                <div style={{ marginTop: "14px", padding: "12px 14px", background: "#f0f7ff", borderRadius: "8px", border: "1px solid #c8dff8" }}>
                  <div style={{ display: "flex", gap: "8px", alignItems: "flex-start" }}>
                    {icons.info}
                    <div>
                      <strong style={{ fontSize: "12px", display: "block" }}>การจัดการ Role ผู้ใช้</strong>
                      <small style={{ color: "#555", lineHeight: 1.5, display: "block", marginTop: "2px" }}>
                        สมาชิกที่สมัครผ่านหน้า Register จะได้ยศ <code>member</code> โดยอัตโนมัติ<br />
                        Admin สามารถเปลี่ยนยศเป็น <code>admin</code> หรือลบบัญชีผู้ใช้ได้จากการจัดการบัญชีด้านล่าง
                      </small>
                    </div>
                  </div>
                </div>
              </div>

              {/* Card 4: User Accounts Management */}
              {role === "admin" && (
                <div className="settings-card">
                  <div className="settings-title">
                    <div className="settings-icon">{icons.users}</div>
                    <div>
                      <h2>จัดการบัญชีผู้ใช้งานระบบ (User Accounts)</h2>
                      <p>รายชื่อผู้ใช้งานทั้งหมดที่สมัครเข้ามาในระบบ สามารถเปลี่ยนยศ หรือลบบัญชีผู้ใช้ได้</p>
                    </div>
                  </div>

                  <div style={{ marginTop: "16px" }}>
                    {userAccounts.length === 0 ? (
                      <p style={{ color: "#888", fontSize: "13px", textAlign: "center", padding: "16px" }}>
                        ยังไม่มีบัญชีผู้ใช้งานที่ลงทะเบียนผ่านหน้าสมัครสมาชิก
                      </p>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                        {userAccounts.map((u) => (
                          <div
                            key={u.id}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              padding: "10px 14px",
                              background: "#f8fafc",
                              borderRadius: "8px",
                              border: "1px solid #dce4ec"
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                              <span style={{
                                width: "32px",
                                height: "32px",
                                borderRadius: "50%",
                                background: u.role === "admin" ? "#dc2626" : "#176bca",
                                color: "#fff",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                                fontWeight: 700,
                                fontSize: "13px"
                              }}>
                                {u.username.slice(0, 1).toUpperCase()}
                              </span>
                              <div>
                                <strong style={{ fontSize: "13px", display: "block" }}>
                                  {u.username}
                                  {u.username === username && (
                                    <small style={{ color: "#16a34a", marginLeft: "6px", fontWeight: 600 }}>(บัญชีปัจจุบัน)</small>
                                  )}
                                </strong>
                                <span style={{
                                  fontSize: "11px",
                                  fontWeight: 600,
                                  color: u.role === "admin" ? "#dc2626" : "#2563eb",
                                  background: u.role === "admin" ? "#fee2e2" : "#dbeafe",
                                  padding: "2px 8px",
                                  borderRadius: "4px"
                                }}>
                                  {u.role === "admin" ? "ผู้ดูแล (Admin)" : "สมาชิก (Member)"}
                                </span>
                              </div>
                            </div>

                            <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                              <button
                                type="button"
                                onClick={() => handleToggleUserRole(u)}
                                className="outline-button"
                                style={{ height: "32px", fontSize: "12px", padding: "0 10px" }}
                                title="สลับยศ Admin / Member"
                              >
                                {u.role === "admin" ? "เปลี่ยนเป็น Member" : "เลื่อนขั้นเป็น Admin"}
                              </button>
                              {u.username !== username && (
                                <button
                                  type="button"
                                  onClick={() => handleDeleteUserAccount(u)}
                                  style={{
                                    border: 0,
                                    background: "#fee2e2",
                                    color: "#dc2626",
                                    borderRadius: "6px",
                                    padding: "0 10px",
                                    height: "32px",
                                    display: "flex",
                                    alignItems: "center",
                                    gap: "4px",
                                    cursor: "pointer",
                                    fontSize: "12px",
                                    fontWeight: 600
                                  }}
                                  title={`ลบบัญชี ${u.username}`}
                                >
                                  {icons.trash} ลบผู้ใช้
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>
        )}
      </main>

      {/* ======================== MODAL: PLAYER DETAIL ======================== */}
      {selectedRow && (
        <PlayerDetailModal
          row={selectedRow}
          memberList={memberList}
          commissionRate={commissionRate}
          defaultCarryCount={defaultCarryCount}
          onClose={() => setSelectedRow(null)}
        />
      )}

      {/* ======================== MODAL: ADD / EDIT PAYMENT ======================== */}
      {(showAdd || editRow) && (
        <div className="modal-backdrop" onMouseDown={() => { setShowAdd(false); setEditRow(null); }}>
          <form
            className="modal"
            onSubmit={savePayment}
            onMouseDown={(e) => e.stopPropagation()}
            style={{ width: "520px", maxHeight: "90vh" }}
          >
            <button type="button" className="modal-close" onClick={() => { setShowAdd(false); setEditRow(null); }}>×</button>
            <span className="eyebrow">{editRow ? `แก้ไขรอบ ${editRow.dungeon}` : "เพิ่มรอบใหม่"}</span>
            <h2>{editRow ? "แก้ไขข้อมูลรอบดันเจี้ยน" : "บันทึกรอบดันเจี้ยน"}</h2>
            <p>บันทึกรายละเอียด เลือกลูกค้า ทีมแบก และแนบสลิป</p>

            <div className="modal-scroll" style={{ maxHeight: "62vh", overflowY: "auto", paddingRight: "4px" }}>
              <div className="form-grid">
                <label className="field">
                  <span>วันที่</span>
                  <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                    <input
                      name="date"
                      type="text"
                      required
                      value={formDate || getNowDateStr()}
                      onChange={(e) => setFormDate(e.target.value)}
                      placeholder={getNowDateStr()}
                      style={{ width: "100%", paddingRight: "34px", boxSizing: "border-box" }}
                    />
                    <input
                      type="date"
                      id="date-picker-helper"
                      style={{
                        position: "absolute",
                        right: "4px",
                        width: "28px",
                        height: "28px",
                        opacity: 0,
                        cursor: "pointer",
                        zIndex: 2
                      }}
                      onChange={(e) => {
                        if (!e.target.value) return;
                        const [yyyy, mm, dd] = e.target.value.split("-");
                        if (yyyy && mm && dd) {
                          const thaiYear = Number(yyyy) + 543;
                          setFormDate(`${dd}/${mm}/${thaiYear}`);
                        }
                      }}
                    />
                    <span
                      style={{
                        position: "absolute",
                        right: "8px",
                        pointerEvents: "none",
                        color: "#64748b",
                        display: "flex",
                        alignItems: "center"
                      }}
                      title="เลือกจากปฏิทิน"
                    >
                      {icons.calendar}
                    </span>
                  </div>
                </label>
                <label className="field">
                  <span>เวลา</span>
                  <input
                    name="time"
                    type="time"
                    required
                    value={formTime || getNowTimeStr()}
                    onChange={(e) => setFormTime(e.target.value)}
                  />
                </label>
              </div>

              {/* Level 1: Dungeon */}
              <label className="field">
                <span>ดันเจี้ยน</span>
                <select
                  value={formDungeonId}
                  onChange={(e) => {
                    const tmpl = dungeonTemplates.find((t) => t.id === e.target.value);
                    setFormDungeonId(e.target.value);
                    const isMayaTmpl = Boolean(tmpl && (tmpl.id.toLowerCase().includes("maya") || tmpl.name.toLowerCase().includes("maya")));
                    const firstDiff = isMayaTmpl ? undefined : tmpl?.difficulties[0];
                    setFormDiffName(firstDiff?.name || "");
                    setSelectedTiers([]);
                    setFormSaleOverride(0);
                    setTierPlayerMap({});
                    setIsSplitCarry(false);
                  }}
                >
                  {dungeonTemplates.map((t) => (
                    <option key={t.id} value={t.id}>{t.name}</option>
                  ))}
                </select>
              </label>

              {/* Level 2: Difficulty */}
              {selectedTemplate && selectedTemplate.difficulties.length > 1 && !isMaya && (
                <label className="field">
                  <span>ความยาก</span>
                  <select
                    value={formDiffName}
                    onChange={(e) => {
                      setFormDiffName(e.target.value);
                      setSelectedTiers([]);
                      setFormSaleOverride(0);
                      setTierPlayerMap({});
                      setIsSplitCarry(false);
                    }}
                  >
                    {selectedTemplate.difficulties.map((d) => (
                      <option key={d.name} value={d.name}>{d.name || "ระดับเดียว"}</option>
                    ))}
                  </select>
                </label>
              )}

              {/* Level 3: Tier multi-select chips */}
              {selectedDiff && selectedDiff.tiers.length > 0 && (
                <div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", margin: "10px 0 6px" }}>
                    <strong style={{ fontSize: "13px" }}>
                      {isMaya ? "เลือกระดับ/ชั้นที่ลง (เลือกได้ 1 รายการ)" : "เลือกชั้นที่ลง"}
                    </strong>
                    <div style={{ display: "flex", gap: "6px" }}>
                      {!isMaya && (
                        <button type="button" className="tier-quick-btn" onClick={() => {
                          // Pick individual floors, avoiding mixing bundle (e.g. เหมา 1-5) with 1, 2, 3, 4, 5
                          const nonRange = selectedDiff.tiers.filter((t) => !/\d+\s*-\s*\d+/.test(t.label));
                          const all = nonRange.length > 0 ? nonRange : [...selectedDiff.tiers];
                          const nextTiers = all.map((t) => {
                            const existing = selectedTiers.find((st) => st.label === t.label);
                            return { ...t, price: existing?.price || 0 };
                          });
                          setSelectedTiers(nextTiers);
                          setFormSaleOverride(nextTiers.reduce((s, t) => s + (Number(t.price) || 0), 0));
                          setTierPlayerMap({});
                        }}>เหมาทุกชั้น</button>
                      )}
                      <button type="button" className="tier-quick-btn" onClick={() => {
                        setSelectedTiers([]);
                        setFormSaleOverride(0);
                        setTierPlayerMap({});
                      }}>ล้าง</button>
                    </div>
                  </div>
                  <div className="tier-chips-grid">
                    {selectedDiff.tiers.map((tier) => {
                      const isRange = /\d+\s*-\s*\d+/.test(tier.label);
                      const isSelected = selectedTiers.some((t) => t.label === tier.label);
                      const currentSelected = selectedTiers.find((t) => t.label === tier.label);
                      return (
                        <button
                          key={tier.label}
                          type="button"
                          className={`tier-chip-btn${isSelected ? " selected" : ""}`}
                          onClick={() => {
                            const existing = selectedTiers.find((t) => t.label === tier.label);
                            const tierObj: DungeonTier = existing || { label: tier.label, price: 0 };

                            if (isMaya) {
                              // Maya can ONLY select ONE tier at a time!
                              const next = isSelected ? [] : [tierObj];
                              setSelectedTiers(next);
                              setFormSaleOverride(next.reduce((s, t) => s + (Number(t.price) || 0), 0));
                              setTierPlayerMap({});
                              return;
                            }

                            let next: DungeonTier[];
                            if (isSelected) {
                              // Deselect this tier
                              next = selectedTiers.filter((t) => t.label !== tier.label);
                            } else if (isRange) {
                              // Range tier selected → clear all others (mutually exclusive)
                              next = [tierObj];
                            } else {
                              // Individual tier selected → remove any range tiers, add this one
                              const noRanges = selectedTiers.filter((t) => !/\d+\s*-\s*\d+/.test(t.label));
                              next = [...noRanges, tierObj].sort(
                                (a, b) => selectedDiff.tiers.findIndex((x) => x.label === a.label)
                                        - selectedDiff.tiers.findIndex((x) => x.label === b.label)
                              );
                            }
                            setSelectedTiers(next);
                            setFormSaleOverride(next.reduce((s, t) => s + (Number(t.price) || 0), 0));
                            // Clean up tierPlayerMap for removed tiers
                            const newMap = { ...tierPlayerMap };
                            if (isSelected) delete newMap[tier.label];
                            setTierPlayerMap(newMap);
                          }}
                        >
                          <span className="tier-chip-label">
                            {isMaya ? tier.label.replace(/^ชั้น\s*/i, "") : `ชั้น ${tier.label.replace(/^ชั้น\s*/i, "")}`}
                          </span>
                          {currentSelected && currentSelected.price > 0 && (
                            <span className="tier-chip-price">฿{currentSelected.price.toLocaleString()}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                  {/* Per-Floor Price Input Section */}
                  {selectedTiers.length > 0 && (
                    <div style={{
                      margin: "12px 0 16px",
                      padding: "12px 14px",
                      background: "#f8fafc",
                      borderRadius: "8px",
                      border: "1px solid #cbd5e1"
                    }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                        <strong style={{ fontSize: "12px", color: "#1e293b", display: "flex", alignItems: "center", gap: "6px" }}>
                          ระบุราคาต่อชั้น (บาท)
                        </strong>
                        <span style={{ fontSize: "12px", color: "#64748b" }}>
                          รวมราคาฐาน: <strong style={{ color: "#16a34a", fontSize: "13px" }}>฿{selectedTiers.reduce((s, t) => s + (Number(t.price) || 0), 0).toLocaleString()}</strong>
                        </span>
                      </div>
                      <div style={{
                        display: "grid",
                        gridTemplateColumns: selectedTiers.length > 4 ? "repeat(auto-fill, minmax(130px, 1fr))" : `repeat(${selectedTiers.length}, 1fr)`,
                        gap: "8px"
                      }}>
                        {selectedTiers.map((t, idx) => (
                          <div
                            key={t.label}
                            style={{
                              background: "#ffffff",
                              padding: "8px 10px",
                              borderRadius: "6px",
                              border: "1px solid #dce4ec"
                            }}
                          >
                            <label style={{ fontSize: "11px", fontWeight: 700, color: "#475569", display: "block", marginBottom: "4px" }}>
                              {isMaya ? t.label : `ชั้น ${t.label.replace(/^ชั้น\s*/i, "")}`}
                            </label>
                            <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                              <span style={{ fontSize: "12px", color: "#94a3b8" }}>฿</span>
                              <input
                                type="number"
                                min="0"
                                placeholder="0"
                                value={t.price || ""}
                                onChange={(e) => {
                                  const val = Number(e.target.value) || 0;
                                  const updated = [...selectedTiers];
                                  updated[idx] = { ...updated[idx], price: val };
                                  setSelectedTiers(updated);
                                  const total = updated.reduce((s, item) => s + (Number(item.price) || 0), 0);
                                  setFormSaleOverride(total);
                                }}
                                style={{
                                  width: "100%",
                                  height: "30px",
                                  padding: "0 6px",
                                  fontSize: "13px",
                                  fontWeight: 600,
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "4px",
                                  boxSizing: "border-box"
                                }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="form-grid">
                <label className="field">
                  <span>ลูกค้า (CTM)</span>
                  <input name="ctm" required placeholder="ชื่อลูกค้า" defaultValue={editRow?.ctm ?? ""} />
                </label>
                <label className="field">
                  <span>
                    ยอดขายจริง (บาท)
                    {(() => {
                      const baseSum = selectedTiers.reduce((s, t) => s + t.price, 0);
                      if (baseSum <= 0) return null;
                      const discountPct = baseSum > 0 ? Math.round((1 - formSaleOverride / baseSum) * 100) : 0;
                      return (
                        <span style={{ marginLeft: "8px", fontSize: "11px", fontWeight: 600 }}>
                          ฐาน <strong>฿{baseSum.toLocaleString()}</strong>
                          {formSaleOverride > 0 && formSaleOverride !== baseSum && (
                            discountPct > 0
                              ? <span style={{ color: "#e53e3e", marginLeft: "6px" }}>▼ ส่วนลด {discountPct}%</span>
                              : discountPct < 0
                              ? <span style={{ color: "#22c55e", marginLeft: "6px" }}>▲ เกินฐาน {Math.abs(discountPct)}%</span>
                              : null
                          )}
                        </span>
                      );
                    })()}
                  </span>
                  <input
                    key={`sale-${selectedTiers.map((t) => t.label).join("")}`}
                    name="sale"
                    required
                    min="1"
                    type="number"
                    placeholder="400"
                    value={formSaleOverride || ""}
                    onChange={(e) => setFormSaleOverride(Number(e.target.value))}
                  />
                  {(() => {
                    const baseSum = selectedTiers.reduce((s, t) => s + t.price, 0);
                    if (baseSum <= 0 || formSaleOverride <= 0 || formSaleOverride === baseSum) return null;
                    const discountPct = Math.round((1 - formSaleOverride / baseSum) * 100);
                    const diff = baseSum - formSaleOverride;
                    return (
                      <div style={{
                        marginTop: "6px",
                        padding: "8px 12px",
                        borderRadius: "8px",
                        background: discountPct > 0 ? "#fff5f5" : "#f0fdf4",
                        border: `1px solid ${discountPct > 0 ? "#fed7d7" : "#bbf7d0"}`,
                        fontSize: "12px",
                        display: "flex",
                        alignItems: "center",
                        gap: "8px"
                      }}>
                        <span>
                          {discountPct > 0
                            ? <>ส่วนลด <strong style={{ color: "#e53e3e" }}>{discountPct}%</strong> (ลด ฿{Math.abs(diff).toLocaleString()} จากฐาน ฿{baseSum.toLocaleString()})</>
                            : <>เกินฐาน <strong style={{ color: "#16a34a" }}>{Math.abs(discountPct)}%</strong> (เพิ่ม ฿{Math.abs(diff).toLocaleString()} จากฐาน ฿{baseSum.toLocaleString()})</>
                          }
                        </span>
                      </div>
                    );
                  })()}
                </label>
              </div>

              <label className="field">
                <span>รายละเอียดเพิ่มเติม</span>
                <input name="detail" placeholder="เช่น ฟูลเคลียร์ / โบนัส" defaultValue={editRow?.detail ?? "ลงรอบปกติ"} />
              </label>

              <label className="field">
                <span>ผู้ได้รับค่าคอมมิชชั่น {commissionRate}% (คนหาลูกค้า)</span>
                <select
                  name="commissionTo"
                  value={formCommissionTo}
                  onChange={(e) => setFormCommissionTo(e.target.value)}
                >
                  <option value="-">-</option>
                  {memberList.map((p) => (
                    <option key={p.id} value={p.name}>{p.name}</option>
                  ))}
                </select>
              </label>

              {/* Carry Mode: unified vs split */}
              {selectedTiers.length > 0 && (
                <>
                  <div className="carry-mode-tabs">
                    <button
                      type="button"
                      className={`carry-mode-tab${!isSplitCarry ? " active" : ""}`}
                      onClick={() => { setIsSplitCarry(false); setTierPlayerMap({}); }}
                    >
                      แบกพร้อมกัน
                    </button>
                    <button
                      type="button"
                      className={`carry-mode-tab${isSplitCarry ? " active" : ""}`}
                      onClick={() => { setIsSplitCarry(true); setSelectedPlayers([]); }}
                    >
                      แบ่งทีมแต่ละชั้น
                    </button>
                  </div>

                  {/* Banner showing current mode */}
                  {(() => {
                    const expandedCount = expandTiersForSplit(selectedTiers, selectedDiff?.tiers).length;
                    return (
                      <div style={{
                        fontSize: "11px", fontWeight: 700, padding: "5px 10px", borderRadius: "5px", marginBottom: "10px",
                        background: isSplitCarry ? "#fef9c3" : "#f0fdf4",
                        color: isSplitCarry ? "#854d0e" : "#166534",
                        border: isSplitCarry ? "1px solid #fde68a" : "1px solid #bbf7d0"
                      }}>
                        {isSplitCarry
                          ? `โหมดแบ่งทีม — เลือกคนแบกแต่ละชั้นด้านล่าง (${expandedCount} ชั้น)`
                          : `โหมดแบกรวม — เลือกทีมแบกทุกชั้นพร้อมกัน`}
                      </div>
                    );
                  })()}

                  {!isSplitCarry ? (
                    <div>
                      <div className="picker-heading" style={{ display: "flex", justifyContent: "space-between", margin: "10px 0 6px" }}>
                        <strong>เลือกทีมแบก (ทุกชั้น · สูงสุด {defaultCarryCount} คน)</strong>
                        <span style={{ fontSize: "12px", color: selectedPlayers.length === defaultCarryCount ? "#27ae60" : selectedPlayers.length > 0 ? "#176bca" : "#e67e22", fontWeight: 700 }}>
                          เลือกแล้ว {selectedPlayers.length}/{defaultCarryCount} คน
                        </span>
                      </div>
                      <div className="player-picker" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px" }}>
                        {memberList.map((player) => {
                          const isChecked = selectedPlayers.includes(player.id);
                          const isMax = selectedPlayers.length >= defaultCarryCount;
                          const isDisabled = !isChecked && isMax;
                          return (
                            <label
                              key={player.id}
                              className={isChecked ? "selected" : ""}
                              style={{
                                padding: "8px 10px",
                                borderRadius: "6px",
                                border: isChecked ? "1.5px solid #176bca" : "1px solid #dce4ec",
                                background: isChecked ? "#edf5fd" : isDisabled ? "#f8fafc" : "#fff",
                                opacity: isDisabled ? 0.45 : 1,
                                display: "flex",
                                alignItems: "center",
                                gap: "8px",
                                cursor: isDisabled ? "not-allowed" : "pointer"
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={isChecked}
                                disabled={isDisabled}
                                onChange={() => toggleSelectedPlayer(player.id)}
                              />
                              <PlayerAvatar player={player} small />
                              <span style={{ fontSize: "12px", fontWeight: 600 }}>{player.name}</span>
                            </label>
                          );
                        })}
                      </div>
                      {selectedPlayers.length > 0 && selectedTiers.length > 0 && (() => {
                        const breakdownFloors = expandTiersForSplit(selectedTiers, selectedDiff?.tiers);
                        const comMult = 1 - commissionRate / 100;
                        const baseSum = selectedTiers.reduce((s, t) => s + t.price, 0);
                        const effectiveSale = formSaleOverride > 0 ? formSaleOverride : baseSum;
                        const scale = baseSum > 0 ? effectiveSale / baseSum : 1;
                        const discountPct = baseSum > 0 ? Math.round((1 - effectiveSale / baseSum) * 100) : 0;
                        const totalPerPerson = (effectiveSale * comMult) / selectedPlayers.length;

                        return (
                          <div className="live-wage-preview">
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: "8px" }}>
                              <strong style={{ margin: 0, fontSize: "13px" }}>
                                ประมาณการรายได้จริง
                                {discountPct > 0 ? (
                                  <span style={{ color: "#dc2626", marginLeft: "6px", fontSize: "11px", fontWeight: 700 }}>
                                    (ลด {discountPct}% · ยอดจริง ฿{effectiveSale.toLocaleString()})
                                  </span>
                                ) : discountPct < 0 ? (
                                  <span style={{ color: "#16a34a", marginLeft: "6px", fontSize: "11px", fontWeight: 700 }}>
                                    (เกินฐาน {Math.abs(discountPct)}% · ยอดจริง ฿{effectiveSale.toLocaleString()})
                                  </span>
                                ) : (
                                  <span style={{ color: "#6b7280", marginLeft: "6px", fontSize: "11px", fontWeight: 500 }}>
                                    (ราคาฐาน ฿{baseSum.toLocaleString()})
                                  </span>
                                )}
                              </strong>
                              <span style={{ fontSize: "11px", color: "#166534", fontWeight: 600 }}>
                                หักคอม {commissionRate}% · หาร {selectedPlayers.length} คน
                              </span>
                            </div>

                            {/* รายละเอียดแต่ละชั้น: แต่ละชั้นได้คนละกี่บาท */}
                            {breakdownFloors.length > 0 && (
                              <div style={{
                                margin: "6px 0 10px",
                                padding: "8px 10px",
                                background: "#ffffff",
                                borderRadius: "6px",
                                border: "1px solid #bbf7d0"
                              }}>
                                <div style={{ fontSize: "11px", fontWeight: 700, color: "#166534", marginBottom: "6px" }}>
                                  รายได้ต่อคน แยกตามแต่ละชั้น:
                                </div>
                                <div style={{
                                  display: "grid",
                                  gridTemplateColumns: "repeat(auto-fill, minmax(130px, 1fr))",
                                  gap: "6px"
                                }}>
                                  {breakdownFloors.map((fl) => {
                                    const floorPrice = fl.price * scale;
                                    const floorWagePerPerson = (floorPrice * comMult) / selectedPlayers.length;
                                    return (
                                      <div
                                        key={fl.label}
                                        style={{
                                          display: "flex",
                                          justifyContent: "space-between",
                                          alignItems: "center",
                                          padding: "5px 8px",
                                          background: "#f0fdf4",
                                          borderRadius: "4px",
                                          fontSize: "11px"
                                        }}
                                      >
                                        <span style={{ color: "#374151" }}>
                                          {isMaya ? "" : "ชั้น "}{fl.label.replace(/^ชั้น\s*/i, "")}
                                          {scale !== 1 && (
                                            <small style={{ color: "#6b7280", marginLeft: "3px" }}>
                                              (฿{formatMoney(floorPrice)})
                                            </small>
                                          )}
                                        </span>
                                        <b style={{ color: "#15803d", marginLeft: "4px" }}>
                                          ฿{formatMoney(floorWagePerPerson)}
                                        </b>
                                      </div>
                                    );
                                  })}
                                </div>
                                <div style={{
                                  marginTop: "6px",
                                  paddingTop: "6px",
                                  borderTop: "1px dashed #bbf7d0",
                                  display: "flex",
                                  justifyContent: "space-between",
                                  fontSize: "12px",
                                  fontWeight: 700,
                                  color: "#14532d"
                                }}>
                                  <span>รวมทุกชั้นได้คนละ:</span>
                                  <span style={{ color: "#15803d" }}>
                                    ฿{formatMoney(totalPerPerson)} / คน
                                  </span>
                                </div>
                              </div>
                            )}

                            <div className="live-wage-list">
                              {selectedPlayers.map((pid) => {
                                const p = memberList.find((m) => m.id === pid);
                                return (
                                  <div key={pid} className="live-wage-item">
                                    <span>{p?.name || pid}</span>
                                    <b>฿{formatMoney(totalPerPerson)}</b>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                  ) : (
                    <div>
                      {(() => {
                        const expandedTiers = expandTiersForSplit(selectedTiers, selectedDiff?.tiers);
                        const baseSum = selectedTiers.reduce((s, t) => s + t.price, 0);
                        const effectiveSale = formSaleOverride > 0 ? formSaleOverride : baseSum;
                        const scale = baseSum > 0 ? effectiveSale / baseSum : 1;

                        return expandedTiers.map((tier) => {
                          const assigned = tierPlayerMap[tier.label] || [];
                          const tierPriceScaled = tier.price * scale;
                          const tierWage = assigned.length > 0
                            ? (tierPriceScaled * (1 - commissionRate / 100)) / assigned.length
                            : null;
                          return (
                            <div key={tier.label} className="tier-assign-card">
                              <div className="tier-assign-head">
                                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                  <strong>
                                    {isMaya ? "" : "ชั้น "}{tier.label.replace(/^ชั้น\s*/i, "")}
                                  </strong>
                                  <div style={{ display: "inline-flex", alignItems: "center", gap: "3px", background: "#f8fafc", padding: "2px 6px", borderRadius: "4px", border: "1px solid #cbd5e1" }}>
                                    <span style={{ fontSize: "11px", color: "#64748b" }}>฿</span>
                                    <input
                                      type="number"
                                      min="0"
                                      value={tier.price || ""}
                                      placeholder="0"
                                      onChange={(e) => {
                                        const val = Number(e.target.value) || 0;
                                        let updated: DungeonTier[];
                                        if (selectedTiers.some((st) => st.label === tier.label)) {
                                          updated = selectedTiers.map((st) => st.label === tier.label ? { ...st, price: val } : st);
                                        } else {
                                          updated = expandedTiers.map((et) => et.label === tier.label ? { ...et, price: val } : { ...et });
                                        }
                                        setSelectedTiers(updated);
                                        const total = updated.reduce((s, t) => s + (Number(t.price) || 0), 0);
                                        setFormSaleOverride(total);
                                      }}
                                      style={{
                                        width: "68px",
                                        height: "22px",
                                        padding: "0 4px",
                                        fontSize: "12px",
                                        fontWeight: 700,
                                        border: "1px solid #cbd5e1",
                                        borderRadius: "3px",
                                        boxSizing: "border-box"
                                      }}
                                    />
                                  </div>
                                  {scale !== 1 && (
                                    <small style={{ color: "#64748b", fontWeight: 400 }}>
                                      (ปรับตามยอดจริง ฿{formatMoney(tierPriceScaled)})
                                    </small>
                                  )}
                                </div>
                                <small style={{ color: assigned.length === defaultCarryCount ? "#22c55e" : assigned.length > 0 ? "#176bca" : "#f59e0b", fontWeight: 700 }}>
                                  {assigned.length > 0
                                    ? `${assigned.length}/${defaultCarryCount} คน → คนละ ฿${formatMoney(tierWage)}`
                                    : `ยังไม่เลือกคน (สูงสุด ${defaultCarryCount} คน)`}
                                </small>
                              </div>
                              <div className="tier-player-chips">
                                {memberList.map((p) => {
                                  const isOn = assigned.includes(p.id);
                                  const isMax = assigned.length >= defaultCarryCount;
                                  const isDisabled = !isOn && isMax;
                                  return (
                                    <button
                                      key={p.id}
                                      type="button"
                                      className={`tier-pchip${isOn ? " active" : ""}`}
                                      disabled={isDisabled}
                                      style={isDisabled ? { opacity: 0.35, cursor: "not-allowed" } : undefined}
                                      onClick={() => {
                                        if (isDisabled) {
                                          notify(`แต่ละชั้นเลือกคนแบกได้สูงสุด ${defaultCarryCount} คน (ตามที่ตั้งค่าระบบไว้)`);
                                          return;
                                        }
                                        const next = isOn ? assigned.filter((x) => x !== p.id) : [...assigned, p.id];
                                        setTierPlayerMap({ ...tierPlayerMap, [tier.label]: next });
                                      }}
                                    >
                                      {p.name}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        });
                      })()}
                    </div>
                  )}
                </>
              )}

              <div style={{ marginTop: "14px" }}>
                <label className="upload-box" style={{ cursor: "pointer", display: "block" }}>
                  <input type="file" accept="image/*" onChange={handleSlipFile} style={{ display: "none" }} />
                  <div style={{ textAlign: "center", padding: "14px" }}>
                    <span className="upload-icon" style={{ display: "inline-flex", color: "#176bca" }}>{icons.image}</span>
                    <strong style={{ display: "block", marginTop: "4px" }}>
                      {currentSlipBase64 ? "มีรูปสลิปแล้ว (คลิกเพื่อเปลี่ยนรูป)" : "แนบสลิปการโอนเงิน (คลิกเลือกรูปภาพ)"}
                    </strong>
                    <small style={{ color: "#888" }}>รองรับไฟล์รูปภาพ JPG, PNG</small>
                  </div>
                </label>

                {currentSlipBase64 && (
                  <div style={{ marginTop: "8px", display: "flex", alignItems: "center", gap: "10px", padding: "8px", background: "#f0f6fc", borderRadius: "6px" }}>
                    <img src={currentSlipBase64} alt="Preview" style={{ width: "50px", height: "50px", objectFit: "cover", borderRadius: "4px" }} />
                    <span style={{ fontSize: "12px", color: "#176bca", fontWeight: 600 }}>สลิปพร้อมบันทึก</span>
                    <button
                      type="button"
                      onClick={() => setCurrentSlipBase64("")}
                      style={{ marginLeft: "auto", color: "#d9534f", fontSize: "12px", border: 0, background: "none", cursor: "pointer" }}
                    >
                      ลบสลิป
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="modal-actions" style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
              {editRow && (
                <button type="button" className="delete-button" onClick={deletePayment}>
                  {icons.trash} ลบรายการ
                </button>
              )}
              <button
                type="button"
                onClick={() => { setShowAdd(false); setEditRow(null); }}
                style={{ marginLeft: "auto" }}
              >
                ยกเลิก
              </button>
              <button type="submit" className="primary-button">
                บันทึกรายการ
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ======================== MODAL: ADD MEMBER ======================== */}
      {showMemberForm && role === "admin" && (
        <div className="modal-backdrop" onMouseDown={() => setShowMemberForm(false)}>
          <form
            className="modal member-form"
            onSubmit={addMember}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button type="button" className="modal-close" onClick={() => setShowMemberForm(false)}>×</button>
            <span className="eyebrow">สมาชิกใหม่</span>
            <h2>เพิ่มสมาชิกเข้าทีม</h2>
            <p>กรอกเพียงชื่อผู้เล่น ก็สามารถเลือกในรายการดันเจี้ยนได้ทันที (ไม่ต้องกรอกอีเมล)</p>

            <label className="field" style={{ marginTop: "16px" }}>
              <span>ชื่อผู้เล่น / Player Name</span>
              <input
                required
                autoFocus
                placeholder="เช่น K.Arm หรือ นิว"
                value={newMemberName}
                onChange={(e) => setNewMemberName(e.target.value)}
              />
            </label>

            <div className="modal-actions" style={{ marginTop: "20px" }}>
              <button type="button" onClick={() => setShowMemberForm(false)}>ยกเลิก</button>
              <button type="submit" className="primary-button">+ เพิ่มสมาชิกเข้าทีม</button>
            </div>
          </form>
        </div>
      )}

      {/* ======================== MODAL: EDIT MEMBER ======================== */}
      {editingPlayer && role === "admin" && (
        <div className="modal-backdrop" onMouseDown={() => setEditingPlayer(null)}>
          <form
            className="modal"
            onSubmit={handleSavePlayerEdit}
            onMouseDown={(e) => e.stopPropagation()}
            style={{ width: "420px" }}
          >
            <button type="button" className="modal-close" onClick={() => setEditingPlayer(null)}>×</button>
            <span className="eyebrow">แก้ไขสมาชิก</span>
            <h2>แก้ไขชื่อสมาชิก</h2>
            <p>เปลี่ยนชื่อของ <strong>{editingPlayer.name}</strong></p>

            <label className="field" style={{ marginTop: "16px" }}>
              <span>ชื่อสมาชิกใหม่ / Player Name</span>
              <input
                required
                autoFocus
                value={editPlayerNameVal}
                onChange={(e) => setEditPlayerNameVal(e.target.value)}
                placeholder="เช่น K.Baki"
              />
            </label>

            <div className="modal-actions" style={{ marginTop: "20px" }}>
              <button type="button" onClick={() => setEditingPlayer(null)}>ยกเลิก</button>
              <button type="submit" className="primary-button">บันทึกชื่อใหม่</button>
            </div>
          </form>
        </div>
      )}

      {/* ======================== MODAL: VIEW FULL SLIP ======================== */}
      {viewSlipUrl && (
        <div className="modal-backdrop" onMouseDown={() => setViewSlipUrl(null)}>
          <div
            className="modal"
            style={{ width: "420px", textAlign: "center", padding: "18px" }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button type="button" className="modal-close" onClick={() => setViewSlipUrl(null)}>×</button>
            <h3 style={{ fontSize: "14px", fontWeight: 700, marginBottom: "12px" }}>สลิปการโอนเงิน</h3>
            <div style={{ maxHeight: "70vh", overflowY: "auto", borderRadius: "6px", border: "1px solid #ddd" }}>
              <img src={viewSlipUrl} alt="Slip" style={{ width: "100%", display: "block" }} />
            </div>
            <button
              type="button"
              className="outline-button"
              style={{ marginTop: "14px", width: "100%" }}
              onClick={() => setViewSlipUrl(null)}
            >
              ปิดหน้าต่าง
            </button>
          </div>
        </div>
      )}

      {/* ======================== MODAL: CONFIRM CYCLE CUTOFF ======================== */}
      {showCutoffModal && role === "admin" && (
        <div className="modal-backdrop" onMouseDown={() => setShowCutoffModal(false)}>
          <div
            className="modal"
            onMouseDown={(e) => e.stopPropagation()}
            style={{ width: "480px", maxHeight: "90vh" }}
          >
            <button type="button" className="modal-close" onClick={() => setShowCutoffModal(false)}>×</button>
            <span className="eyebrow" style={{ color: "#16a34a" }}>จัดการรอบสัปดาห์ (Admin Only)</span>
            <h2>ยืนยันการตัดรอบสัปดาห์</h2>
            <p>สรุปยอดรายได้ประจำสัปดาห์ และเริ่มต้นรอบใหม่สำหรับสัปดาห์นี้</p>

            <div style={{
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "14px",
              margin: "14px 0"
            }}>
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "8px" }}>
                สรุปยอดที่จะตัดรอบ (สัปดาห์นี้):
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", fontSize: "12px" }}>
                <div style={{ background: "#fff", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1" }}>
                  <span style={{ color: "#64748b", display: "block" }}>จำนวนรอบที่เล่น</span>
                  <strong style={{ fontSize: "14px", color: "#0f172a" }}>{currentCycleRows.length} รอบ</strong>
                </div>
                <div style={{ background: "#fff", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1" }}>
                  <span style={{ color: "#64748b", display: "block" }}>ผู้เล่นที่มีรายได้</span>
                  <strong style={{ fontSize: "14px", color: "#0f172a" }}>{weeklySummary.length} คน</strong>
                </div>
                <div style={{ background: "#fff", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1" }}>
                  <span style={{ color: "#64748b", display: "block" }}>ยอดขายรวม</span>
                  <strong style={{ fontSize: "14px", color: "#176bca" }}>
                    ฿{currentCycleRows.reduce((s, r) => s + r.sale, 0).toLocaleString()}
                  </strong>
                </div>
                <div style={{ background: "#fff", padding: "8px 10px", borderRadius: "6px", border: "1px solid #cbd5e1" }}>
                  <span style={{ color: "#64748b", display: "block" }}>กองกลางค่าแรงสุทธิ</span>
                  <strong style={{ fontSize: "14px", color: "#16a34a" }}>
                    ฿{weeklySummary.reduce((s, p) => s + p.wage, 0).toLocaleString()}
                  </strong>
                </div>
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "12px", marginTop: "12px" }}>
              <label className="field">
                <span style={{ fontWeight: 600, color: "#1e293b" }}>
                  1. ชื่อของรอบเก่าที่กำลังจะตัดยอด ({currentCycleRows.length} รอบ)
                </span>
                <input
                  type="text"
                  value={cutoffNote}
                  onChange={(e) => setCutoffNote(e.target.value)}
                  placeholder="เช่น รอบ 24-30 พ.ย. 2569"
                />
                <small style={{ color: "#64748b", marginTop: "2px" }}>
                  ชื่อนี้จะใช้บันทึกเก็บไว้ในประวัติ (History) สามารถย้อนดูหรือแก้ไขชื่อได้ตลอดเวลา
                </small>
              </label>

              <label className="field">
                <span style={{ fontWeight: 600, color: "#1e293b" }}>
                  2. ชื่อ/วันที่ของรอบใหม่ที่จะเริ่มต้น
                </span>
                <input
                  type="text"
                  value={newCycleNameInput}
                  onChange={(e) => setNewCycleNameInput(e.target.value)}
                  placeholder="เช่น รอบ 1-7 ธ.ค. 2569 หรือ สัปดาห์ใหม่ 30/11 (หากเว้นว่างจะแสดง 'สัปดาห์ปัจจุบัน')"
                />
                <small style={{ color: "#64748b", marginTop: "2px" }}>
                  ชื่อสำหรับรอบสัปดาห์ใหม่ที่กำลังจะเริ่มนับ (เริ่มต้นที่ 0 รอบ)
                </small>
              </label>
            </div>

            <div style={{
              background: "#eff6ff",
              border: "1px solid #bfdbfe",
              color: "#1e40af",
              padding: "10px 12px",
              borderRadius: "6px",
              fontSize: "12px",
              margin: "12px 0",
              lineHeight: 1.5
            }}>
              <strong>หมายเหตุ: ข้อมูลประวัติรอบทั้งหมดในตารางจะไม่ถูกลบ</strong> ข้อมูลยังคงอยู่ครบเหมือนเดิม 100% แต่ตารางรายได้ผู้เล่นจะรีเซ็ตเป็น 0 เพื่อเริ่มนับรอบสัปดาห์ใหม่ และคุณยังสามารถเลือกดูย้อนหลังรอบนี้ได้ตลอดเวลา
            </div>

            <div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
              <button
                type="button"
                className="primary-button"
                style={{ flex: 1, background: "#16a34a", borderColor: "#16a34a" }}
                onClick={handleConfirmCutoff}
              >
                ยืนยันตัดรอบและเริ่มสัปดาห์ใหม่
              </button>
              <button
                type="button"
                style={{ padding: "0 16px", height: "38px", border: "1px solid #dce4ec", borderRadius: "6px", background: "#fff", cursor: "pointer" }}
                onClick={() => setShowCutoffModal(false)}
              >
                ยกเลิก
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ======================== MODAL: EDIT CYCLE NAME ======================== */}
      {editingCycle && role === "admin" && (
        <div className="modal-backdrop" onMouseDown={() => setEditingCycle(null)}>
          <form
            className="modal"
            onSubmit={handleSaveCycleNameEdit}
            onMouseDown={(e) => e.stopPropagation()}
            style={{ width: "420px" }}
          >
            <button type="button" className="modal-close" onClick={() => setEditingCycle(null)}>×</button>
            <span className="eyebrow" style={{ color: "#176bca" }}>จัดการรอบสัปดาห์</span>
            <h2>แก้ไขชื่อรอบ</h2>
            <p>
              {editingCycle.id === "current"
                ? "แก้ไขชื่อของรอบปัจจุบันที่กำลังบันทึกข้อมูลอยู่"
                : "แก้ไขชื่อหรือหมายเหตุของรอบเก่าในประวัติ"}
            </p>

            <label className="field" style={{ marginTop: "16px" }}>
              <span>ชื่อรอบ</span>
              <input
                required
                autoFocus
                value={editCycleNameVal}
                onChange={(e) => setEditCycleNameVal(e.target.value)}
                placeholder="เช่น รอบ 24-30 พ.ย. 2569"
              />
            </label>

            <div className="modal-actions" style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
              <button
                type="submit"
                className="primary-button"
                style={{ flex: 1, background: "#16a34a", borderColor: "#16a34a" }}
              >
                บันทึกการแก้ไข
              </button>
              <button
                type="button"
                style={{ padding: "0 16px", height: "38px", border: "1px solid #dce4ec", borderRadius: "6px", background: "#fff", cursor: "pointer" }}
                onClick={() => setEditingCycle(null)}
              >
                ยกเลิก
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Toast Notification */}
      {toast && (
        <div className="toast">
          <span>สำเร็จ</span>
          {toast}
        </div>
      )}
    </div>
  );
}

// ======================== ROOT APP COMPONENT ========================
export default function App() {
  const [session, setSession] = useState<{ role: Role; username: string }>(() => {
    const savedRole = localStorage.getItem("47manage_role") as Role | null;
    const savedUser = localStorage.getItem("47manage_username") || "";
    if (savedRole === "admin" && savedUser) {
      return { role: "admin", username: savedUser };
    }
    // Default to visitor / member view mode directly without prompting
    return { role: "member", username: "ผู้เยี่ยมชม" };
  });

  const [showAdminAuth, setShowAdminAuth] = useState(false);

  const handleAdminLogin = (username: string) => {
    localStorage.setItem("47manage_role", "admin");
    localStorage.setItem("47manage_username", username);
    setSession({ role: "admin", username });
    setShowAdminAuth(false);
  };

  const handleLogout = () => {
    localStorage.removeItem("47manage_role");
    localStorage.removeItem("47manage_username");
    setSession({ role: "member", username: "ผู้เยี่ยมชม" });
  };

  return (
    <>
      <Dashboard
        role={session.role}
        username={session.username}
        onLogout={handleLogout}
        onOpenAdminLogin={() => setShowAdminAuth(true)}
      />
      {showAdminAuth && (
        <AdminAuthModal
          onLogin={handleAdminLogin}
          onClose={() => setShowAdminAuth(false)}
        />
      )}
    </>
  );
}
