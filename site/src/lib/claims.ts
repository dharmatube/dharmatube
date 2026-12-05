// What the site promises about itself in its description, home tagline and /about heading. "With translated
// subtitles" is said only once videos have them (walkthrough 11-28: no video had a transcript yet, and the claim was
// the first thing a visitor would check).
// To say it again: set SUBTITLES_LIVE to true (the "<key>.subs" strings in every i18n/<lang>.json carry the claim), and
// put ", with translated subtitles" back into public/manifest.webmanifest "description". Bump ASSET_VERSION.
export const SUBTITLES_LIVE = false

/** The i18n key of a string that differs once subtitles are live (site.description, home.intro, about.words). */
export const claimKey = (key: 'site.description' | 'home.intro' | 'about.words') => (SUBTITLES_LIVE ? `${key}.subs` : key)
