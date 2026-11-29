// Language helpers. Nothing here assumes which languages the learner uses:
// everything is derived from the BCP-47 locales stored on the profile.

/** Locales Azure speech-to-text, pronunciation assessment and neural TTS all support well. */
export const LOCALES: Record<string, string> = {
  'en-US': 'en-US-AvaMultilingualNeural',
  'en-GB': 'en-GB-SoniaNeural',
  'es-MX': 'es-MX-DaliaNeural',
  'es-ES': 'es-ES-ElviraNeural',
  'fr-FR': 'fr-FR-DeniseNeural',
  'de-DE': 'de-DE-KatjaNeural',
  'it-IT': 'it-IT-ElsaNeural',
  'pt-BR': 'pt-BR-FranciscaNeural',
  'ja-JP': 'ja-JP-NanamiNeural',
  'zh-CN': 'zh-CN-XiaoxiaoNeural',
};

export function voiceFor(locale: string): string {
  return LOCALES[locale] ?? LOCALES['en-US'];
}

/** "en-US" -> "English (United States)" in English, for prompts and labels. */
export function langName(locale: string, inLocale = 'en'): string {
  try {
    return new Intl.DisplayNames([inLocale], { type: 'language' }).of(locale) ?? locale;
  } catch {
    return locale;
  }
}

/** "en-US" -> "English", used inside prompts (shorter = fewer tokens). */
export function shortLangName(locale: string): string {
  return langName(locale.split('-')[0]);
}
