// A chat / email attachment is stored as <time>_<random>_<sanitised name>, so
// the last part of its URL is not the name the sender's file had. The `download`
// attribute cannot fix that: browsers ignore it for a file on another origin,
// and storage is another origin. Storage itself can: `?download=<name>` makes
// it answer with that file name, so the saved file is called what was sent.
export const downloadUrl = (url, name) => {
  if (!url || !name || !String(url).includes('/storage/v1/object/')) return url;
  return `${url}${String(url).includes('?') ? '&' : '?'}download=${encodeURIComponent(name)}`;
};
