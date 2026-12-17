// The subtitles of the videos opened full size: which of a video's tracks is shown, the viewer's
// choice, and the languages by name. useSubtitles gives a player the tracks of the video it shows;
// components/viewer/Subtitles draws them.
import { useEffect, useState, useSyncExternalStore } from "react";
import { api } from "@/api/client";
import { formatCount } from "@/lib/numbers";
import type { SubtitleTrack } from "@/types";

// The languages offered for a new track: ISO 639-1's, without those that go by another tag today, and
// a few more. The server stores every one of these tags as it is written here. The names are Unicode's
// (CLDR), written out because Chrome has none for about sixty of these languages.
const LANGUAGES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    aa: "Afar", ab: "Abkhazian", ae: "Avestan", af: "Afrikaans", ak: "Akan", am: "Amharic", an: "Aragonese",
    ar: "Arabic", as: "Assamese", av: "Avaric", ay: "Aymara", az: "Azerbaijani", ba: "Bashkir", be: "Belarusian",
    bg: "Bulgarian", bi: "Bislama", bm: "Bambara", bn: "Bangla", bo: "Tibetan", br: "Breton", bs: "Bosnian",
    ca: "Catalan", ce: "Chechen", ch: "Chamorro", co: "Corsican", cr: "Cree", cs: "Czech", cu: "Church Slavic",
    cv: "Chuvash", cy: "Welsh", da: "Danish", de: "German", dv: "Divehi", dz: "Dzongkha", ee: "Ewe", el: "Greek",
    en: "English", eo: "Esperanto", es: "Spanish", et: "Estonian", eu: "Basque", fa: "Persian", ff: "Fula",
    fi: "Finnish", fj: "Fijian", fo: "Faroese", fr: "French", fy: "Western Frisian", ga: "Irish",
    gd: "Scottish Gaelic", gl: "Galician", gn: "Guarani", gu: "Gujarati", gv: "Manx", ha: "Hausa", he: "Hebrew",
    hi: "Hindi", ho: "Hiri Motu", hr: "Croatian", ht: "Haitian Creole", hu: "Hungarian", hy: "Armenian", hz: "Herero",
    ia: "Interlingua", id: "Indonesian", ie: "Interlingue", ig: "Igbo", ii: "Sichuan Yi", ik: "Inupiaq", io: "Ido",
    is: "Icelandic", it: "Italian", iu: "Inuktitut", ja: "Japanese", jv: "Javanese", ka: "Georgian", kg: "Kongo",
    ki: "Kikuyu", kj: "Kuanyama", kk: "Kazakh", kl: "Kalaallisut", km: "Khmer", kn: "Kannada", ko: "Korean",
    kr: "Kanuri", ks: "Kashmiri", ku: "Kurdish", kv: "Komi", kw: "Cornish", ky: "Kyrgyz", la: "Latin",
    lb: "Luxembourgish", lg: "Ganda", li: "Limburgish", ln: "Lingala", lo: "Lao", lt: "Lithuanian",
    lu: "Luba-Katanga", lv: "Latvian", mg: "Malagasy", mh: "Marshallese", mi: "Māori", mk: "Macedonian",
    ml: "Malayalam", mn: "Mongolian", mr: "Marathi", ms: "Malay", mt: "Maltese", my: "Burmese", na: "Nauru",
    nb: "Norwegian Bokmål", nd: "North Ndebele", ne: "Nepali", ng: "Ndonga", nl: "Dutch", nn: "Norwegian Nynorsk",
    no: "Norwegian", nr: "South Ndebele", nv: "Navajo", ny: "Nyanja", oc: "Occitan", oj: "Ojibwa", om: "Oromo",
    or: "Odia", os: "Ossetic", pa: "Punjabi", pi: "Pali", pl: "Polish", ps: "Pashto", pt: "Portuguese", qu: "Quechua",
    rm: "Romansh", rn: "Rundi", ro: "Romanian", ru: "Russian", rw: "Kinyarwanda", sa: "Sanskrit", sc: "Sardinian",
    sd: "Sindhi", se: "Northern Sami", sg: "Sango", si: "Sinhala", sk: "Slovak", sl: "Slovenian", sm: "Samoan",
    sn: "Shona", so: "Somali", sq: "Albanian", sr: "Serbian", ss: "Swati", st: "Southern Sotho", su: "Sundanese",
    sv: "Swedish", sw: "Swahili", ta: "Tamil", te: "Telugu", tg: "Tajik", th: "Thai", ti: "Tigrinya", tk: "Turkmen",
    tn: "Tswana", to: "Tongan", tr: "Turkish", ts: "Tsonga", tt: "Tatar", ty: "Tahitian", ug: "Uyghur",
    uk: "Ukrainian", ur: "Urdu", uz: "Uzbek", ve: "Venda", vi: "Vietnamese", vo: "Volapük", wa: "Walloon",
    wo: "Wolof", xh: "Xhosa", yi: "Yiddish", yo: "Yoruba", za: "Zhuang", zh: "Chinese", zu: "Zulu", ast: "Asturian",
    ceb: "Cebuano", csb: "Kashubian", fil: "Filipino", gsw: "Swiss German", haw: "Hawaiian", hsb: "Upper Sorbian",
    nds: "Low German", scn: "Sicilian", szl: "Silesian", yue: "Cantonese", "es-419": "Spanish (Latin America)",
    "pt-BR": "Portuguese (Brazil)", "sr-Latn": "Serbian (Latin)", "zh-Hans": "Chinese (Simplified)",
    "zh-Hant": "Chinese (Traditional)",
  })
);

// The server's limit (maxSubtitleBytes), checked here too: a proxy in front of it would take the
// whole file before the server could refuse it.
export const MAX_SUBTITLE_BYTES = 2 * 1024 * 1024;
export const SUBTITLE_TOO_LARGE = "A subtitle file can be at most 2 MB.";

let names: Intl.DisplayNames | null = null;

// A language by its English name, as the app's other words: "Hungarian", "Portuguese (Brazil)". A
// track from a script can be in one the list does not offer ("fr-CA"): the browser names those, and a
// tag it has no name for stays as it is.
export function languageName(tag: string): string {
  const offered = LANGUAGES.get(tag);
  if (offered !== undefined) return offered;
  try {
    names ??= new Intl.DisplayNames(["en"], { type: "language", languageDisplay: "standard" });
    return names.of(tag) ?? tag;
  } catch {
    return tag;
  }
}

export interface LanguageOption {
  tag: string;
  name: string;
}

// The languages to choose from, by name: the browser's own apart, for the top of the list.
export function languageOptions(preferred: readonly string[]): { own: LanguageOption[]; others: LanguageOption[] } {
  const own = new Set<string>();
  for (const tag of preferred) {
    const known = knownLanguage(tag);
    if (known) own.add(known);
  }
  const option = (tag: string) => ({ tag, name: languageName(tag) });
  return {
    own: [...own].map(option),
    others: [...LANGUAGES.keys()]
      .filter((tag) => !own.has(tag))
      .map(option)
      .sort((a, b) => a.name.localeCompare(b.name, "en")),
  };
}

// The offered language a tag means: itself ("pt-BR"), in its script ("zh-TW" is "zh-Hant"), or
// without its region ("en-US" is "en", "eng" too). Null for what is no such language.
function knownLanguage(tag: string): string | null {
  try {
    const locale = new Intl.Locale(tag);
    const written = [locale.baseName, `${locale.language}-${locale.maximize().script}`, locale.language];
    return written.find((t) => LANGUAGES.has(t)) ?? null;
  } catch {
    return null;
  }
}

// What players and subtitle sites put after the language: "clip.en.forced.srt".
const NAME_SUFFIXES = new Set(["forced", "sdh", "cc"]);

// The language a subtitle file's name gives after a dot, as video players read it: "clip.en.srt",
// "clip.pt-BR.vtt". Null when it gives none.
export function guessLanguage(fileName: string): string | null {
  const parts = fileName.split(".").slice(0, -1);
  while (parts.length > 1 && NAME_SUFFIXES.has(parts[parts.length - 1].toLowerCase())) parts.pop();
  const last = parts[parts.length - 1]?.replace(/_/g, "-") ?? "";
  // Two or three letters, then a script or a region: "clip.final.srt" names no language.
  if (parts.length < 2 || !/^[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?$/i.test(last)) return null;
  return knownLanguage(last);
}

// "1 subtitle", "512 subtitles".
export function cuesLabel(cues: number): string {
  return cues === 1 ? "1 subtitle" : `${formatCount(cues)} subtitles`;
}

// What a player says when the viewer changes the subtitles.
export function choiceNotice(language: string | null): string {
  return language === null ? "Subtitles off" : `Subtitles: ${languageName(language)}`;
}

// A player's captions button, by what is on.
export function buttonLabel({ tracks, language }: Pick<VideoSubtitles, "tracks" | "language">): string {
  if (tracks.length === 0) return "No subtitles";
  return language === null ? "Subtitles: off" : `Subtitles: ${languageName(language)}`;
}

// What the viewer chose: a language, null for no subtitles, undefined while they have not.
export type SubtitleChoice = string | null | undefined;

function sameLanguage(tracks: readonly SubtitleTrack[], wanted: string): string | null {
  const primary = (tag: string) => tag.split("-")[0].toLowerCase();
  const exact = tracks.find((t) => t.language.toLowerCase() === wanted.toLowerCase());
  return (exact ?? tracks.find((t) => primary(t.language) === primary(wanted)))?.language ?? null;
}

// The track to show: the viewer's choice when the video has it, else one in a language of the
// browser's, else the first one. Subtitles are on until the viewer turns them off.
export function pickLanguage(
  tracks: readonly SubtitleTrack[],
  choice: SubtitleChoice,
  preferred: readonly string[]
): string | null {
  if (choice === null || tracks.length === 0) return null;
  for (const wanted of choice === undefined ? preferred : [choice, ...preferred]) {
    const language = sameLanguage(tracks, wanted);
    if (language !== null) return language;
  }
  return tracks[0].language;
}

// The next one round: every language in turn, then none.
export function nextLanguage(tracks: readonly SubtitleTrack[], current: string | null): string | null {
  return tracks[tracks.findIndex((t) => t.language === current) + 1]?.language ?? null;
}

// The viewer's choice holds for every video until the page is loaded again, and is kept nowhere else.
// revision counts the tracks added and deleted on this page, so a player on screen reads them again.
interface SubtitleState {
  choice: SubtitleChoice;
  revision: number;
}

let state: SubtitleState = { choice: undefined, revision: 0 };
const listeners = new Set<() => void>();

function setState(next: Partial<SubtitleState>) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function chooseSubtitles(choice: SubtitleChoice) {
  setState({ choice });
}

// What the C key and the captions buttons do.
export function cycleSubtitles({ tracks, language }: Pick<VideoSubtitles, "tracks" | "language">) {
  if (tracks.length > 0) chooseSubtitles(nextLanguage(tracks, language));
}

// A video's tracks changed: the players on screen read theirs again.
export function subtitlesChanged() {
  setState({ revision: state.revision + 1 });
}

export interface VideoSubtitles {
  mediaId: string | null;
  tracks: readonly SubtitleTrack[];
  // The track shown, null for none.
  language: string | null;
  choice: SubtitleChoice;
}

const NO_TRACKS: readonly SubtitleTrack[] = [];

// The subtitles of the video on screen; null for an item that shows none. A video whose tracks cannot
// be read plays without them.
export function useSubtitles(mediaId: string | null): VideoSubtitles {
  const { choice, revision } = useSyncExternalStore(subscribe, () => state);
  const [loaded, setLoaded] = useState<{ mediaId: string; tracks: SubtitleTrack[] } | null>(null);

  useEffect(() => {
    if (mediaId === null) return;
    const controller = new AbortController();
    api.listSubtitles(mediaId, controller.signal).then(
      (tracks) => {
        if (!controller.signal.aborted) setLoaded({ mediaId, tracks });
      },
      () => {}
    );
    return () => controller.abort();
  }, [mediaId, revision]);

  const tracks = mediaId !== null && loaded?.mediaId === mediaId ? loaded.tracks : NO_TRACKS;
  return { mediaId, tracks, language: pickLanguage(tracks, choice, navigator.languages), choice };
}
