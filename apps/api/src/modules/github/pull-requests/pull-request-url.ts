export interface PullRequestAddress {
  /** `owner/name`, as written. */
  fullName: string;
  number: number;
}

const PATH =
  /^\/([\w-]+\/[\w.-]+)\/pull\/([1-9]\d{0,8})(?:\/(?:files|changes|commits|checks)(?:\/[\w.-]*)*)?\/?$/;

/**
 * The pull request an address names (UL-334), or null when it is not one on github.com. The address
 * is only read, never requested: whatever is typed here, the api asks nobody but GitHub's API, about
 * the connected repository.
 */
export function parsePullRequestUrl(input: string): PullRequestAddress | null {
  const url = URL.parse(input);
  if (url?.protocol !== 'https:' || url.host !== 'github.com') return null;
  if (url.username !== '' || url.password !== '') return null;
  const [, fullName, number] = PATH.exec(url.pathname) ?? [];
  return fullName && number ? { fullName, number: Number(number) } : null;
}

/** GitHub's names do not depend on the case of their letters. */
export const isSameRepository = (one: string, two: string): boolean =>
  one.toLowerCase() === two.toLowerCase();
