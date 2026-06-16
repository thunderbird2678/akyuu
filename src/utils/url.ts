const encodePath = (filePath: string): string => {
  const normalized = filePath.replace(/\\/g, "/");
  const encoded = normalized.split("/").map(encodeURIComponent).join("/");
  return encoded.replace(/^\//, "");
};

export const toSwiftImgUrl = (filePath: string): string =>
  `swift-img://localhost/${encodePath(filePath)}`;

/*
 * `?thumb=1` flips the protocol handler into cached-thumbnail mode. The
 * thumbnail size is fixed on the backend (one bucket serves grid and
 * filmstrip both), so this helper intentionally does not take a width -
 * callers shouldn't be in the business of picking a bucket.
 */
export const toSwiftThumbUrl = (filePath: string): string =>
  `swift-img://localhost/${encodePath(filePath)}?thumb=1`;
