export interface UserProfile {
  displayName: string
  avatar: string
}

export interface AvatarPreset {
  emoji: string
  bg: string
}

export const AVATAR_PRESETS: AvatarPreset[] = [
  { emoji: '🦊', bg: 'from-amber-500/30 to-orange-600/30 border-amber-400/40' },
  { emoji: '🦉', bg: 'from-indigo-500/30 to-violet-600/30 border-indigo-400/40' },
  { emoji: '🐱', bg: 'from-rose-500/30 to-pink-600/30 border-rose-400/40' },
  { emoji: '🐼', bg: 'from-zinc-400/25 to-zinc-600/30 border-zinc-400/40' },
  { emoji: '🦁', bg: 'from-yellow-500/30 to-amber-600/30 border-yellow-400/40' },
  { emoji: '🐸', bg: 'from-emerald-500/30 to-green-600/30 border-emerald-400/40' },
  { emoji: '🐙', bg: 'from-fuchsia-500/30 to-purple-600/30 border-fuchsia-400/40' },
  { emoji: '🦄', bg: 'from-pink-500/30 to-violet-600/30 border-pink-400/40' },
  { emoji: '⚡', bg: 'from-emerald-400/30 to-teal-600/30 border-emerald-400/50' },
  { emoji: '🚀', bg: 'from-sky-500/30 to-blue-600/30 border-sky-400/40' },
  { emoji: '👾', bg: 'from-violet-500/30 to-purple-700/30 border-violet-400/40' },
  { emoji: '🤖', bg: 'from-cyan-500/30 to-sky-600/30 border-cyan-400/40' },
  { emoji: '🐉', bg: 'from-red-500/30 to-amber-600/30 border-red-400/40' },
  { emoji: '🐳', bg: 'from-blue-500/30 to-cyan-600/30 border-blue-400/40' },
  { emoji: '🦋', bg: 'from-teal-500/30 to-sky-600/30 border-teal-400/40' },
  { emoji: '🦖', bg: 'from-lime-500/30 to-emerald-600/30 border-lime-400/40' },
]

const ADJECTIVES = [
  'Neon',
  'Cyber',
  'Fiber',
  'Solar',
  'Mint',
  'Swift',
  'Hyper',
  'Cosmic',
  'Lunar',
  'Nova',
  'Pixel',
  'Turbo',
  'Apex',
  'Zero',
  'Shadow',
  'Spark',
]

const NOUNS = [
  'Fox',
  'Owl',
  'Lynx',
  'Wolf',
  'Koala',
  'Hawk',
  'Tiger',
  'Whale',
  'Panda',
  'Viper',
  'Falcon',
  'Otter',
  'Cobra',
  'Drake',
  'Manta',
  'Raven',
]

const PROFILE_STORAGE_KEY = 'fiberroom_profile_v1'

export function generateRandomProfile(): UserProfile {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)]
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)]
  const num = 10 + Math.floor(Math.random() * 90)
  const preset = AVATAR_PRESETS[Math.floor(Math.random() * AVATAR_PRESETS.length)]
  return {
    displayName: `${adj}${noun}${num}`,
    avatar: preset.emoji,
  }
}

export function loadOrCreateProfile(): UserProfile {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<UserProfile>
      if (parsed.displayName && parsed.displayName.trim() && parsed.avatar) {
        return {
          displayName: parsed.displayName.trim(),
          avatar: parsed.avatar,
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  const fresh = generateRandomProfile()
  saveProfile(fresh)
  return fresh
}

export function saveProfile(profile: UserProfile): void {
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile))
  } catch {
    // ignore
  }
}

export function getAvatarBg(emoji?: string): string {
  const found = AVATAR_PRESETS.find((p) => p.emoji === emoji)
  return found ? found.bg : 'from-emerald-500/25 to-zinc-800 border-emerald-500/35'
}
