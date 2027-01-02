/** What a saved copy of a recording is called, in the app's language. */
import path from "node:path";
import { translate, type Language } from "../../shared/i18n";
import type { CopyForm } from "../../shared/provenance";
import { recordingTitle, versionName, type VersionSubject } from "../../shared/versions";

/**
 * An earlier export's ending, in either language: 「（剪輯版）」, 「（剪輯版 2）」, " (edited)", " (edited 2)", and
 * 「（已編輯）」, which Traditional Chinese exports were named before 「（剪輯版）」.
 */
const EDITED_ENDING = new RegExp(`(?:${[...(["en", "zh-TW"] as const).flatMap((language) => [
  translate("{title} (edited)", language, { title: "" }),
  translate("{title} (edited {number})", language, { title: "", number: "\u0001" }),
]), "（已編輯）", "（已編輯 \u0001）"].map((ending) => ending.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("\u0001", "\\d+")).join("|")})$`);

/**
 * `<title> (edited).mp4`, then `<title> (edited 2).mp4` and on, in the app's language: 「<title>（已編輯）.mp4」. An
 * export edited again counts on from its source's title (2026-10-26): 「Talk（已編輯）」 exports as 「Talk（已編輯 2）」, not
 * 「Talk（已編輯）（已編輯）」.
 */
export function editedName(title: string, attempt: number, language?: Language): string {
  title = title.replace(EDITED_ENDING, "") || title;
  return `${attempt <= 1 ? translate("{title} (edited)", language, { title }) : translate("{title} (edited {number})", language, { title, number: attempt })}.mp4`;
}

/** A saved Video is labelled as edited even when its editable source has a different on-disk extension.
 * Collisions use a separate parenthesized number, regardless of form or destination folder.
 */
export function copyName(form: CopyForm, subject: VersionSubject, _beside: boolean, attempt: number, language?: Language): string {
  const title = recordingTitle(subject.fileName);
  const withoutNumber = title.replace(/ \(\d+\)$/, "");
  const name = form === "video"
    ? editedName(EDITED_ENDING.test(withoutNumber) ? withoutNumber : title, 1, language)
    : versionName(form, { ...subject, edited: true }, language);
  if (attempt <= 1) return name;
  const extension = path.extname(name);
  return `${name.slice(0, name.length - extension.length)} (${attempt})${extension}`;
}
