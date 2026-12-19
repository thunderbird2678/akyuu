const encodePath = (filePath: string): string => {
  const normalized = filePath.replace(/\\/g, "/");
  const encoded = normalized.split("/").map(encodeURIComponent).join("/");
  return encoded.replace(/^\//, "");
};

const revQuery = (rev: number | undefined, sep: "?" | "&"): string =>
  rev === undefined ? "" : `${sep}v=${rev}`;

export const toSwiftImgUrl = (filePath: string, rev?: number): string =>
  `swift-img://localhost/${encodePath(filePath)}${revQuery(rev, "?")}`;

/*
 * `?thumb=1` flips the protocol handler into cached-thumbnail mode. The
 * thumbnail size is fixed on the backend (one bucket serves grid and
 * filmstrip both), so this helper intentionally does not take a width -
 * callers shouldn't be in the business of picking a bucket.
 */
export const toSwiftThumbUrl = (filePath: string, rev?: number): string =>
  `swift-img://localhost/${encodePath(filePath)}?thumb=1${revQuery(rev, "&")}`;
