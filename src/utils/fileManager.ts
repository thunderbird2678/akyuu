/*
 * Platform-specific names for the OS file manager, shared by the photo and
 * folder right-click menus so the wording stays in step.
 */
const platform = navigator.platform;
const isMac = /Mac/i.test(platform);
const isWindows = /Win/i.test(platform);

/** Select a file in its parent folder (photo menu). */
export const REVEAL_LABEL = isMac
  ? "Reveal in Finder"
  : isWindows
    ? "Show in File Explorer"
    : "Show in File Manager";

/** Open a folder to show its contents (sidebar folder menu). */
export const OPEN_FOLDER_LABEL = isMac
  ? "Open in Finder"
  : isWindows
    ? "Open in File Explorer"
    : "Open in File Manager";
