import { Post } from '@mattermost/types/posts';

import {
  HISTORY_PAGE_SIZE,
  MAX_HISTORY_PAGES,
  MattermostClient,
  SINCE_WINDOW_CAP,
} from '../mattermost-client';

/**
 * A channel served the way the live server does it.
 *
 * `GET /channels/{id}/posts?since=`: rows with `update_at > since`, cut at
 * SINCE_WINDOW_CAP by creation time with no marker, plus the roots of threads replied
 * to among them. A capped answer sets the per-channel last-post-time cache to the
 * highest `update_at` it served, and any later `since` at or past that value comes
 * back empty — the cache is only reset by a new post, which these tests never write.
 *
 * `GET /channels/{id}/posts?page=`: posts newest first by `create_at`, deleted ones
 * hidden, and `posts` also carries the roots of threads replied to on the page.
 */
let channelPosts: Post[] = [];
let lastPostTimeCache: number | undefined;

const getPostsSince = jest.fn(async (_channelId: string, since: number) => {
  if (lastPostTimeCache !== undefined && lastPostTimeCache <= since) {
    return { posts: {}, order: [] };
  }
  const rows = channelPosts
    .filter(post => post.update_at > since)
    .sort((a, b) => a.create_at - b.create_at)
    .slice(0, SINCE_WINDOW_CAP);
  lastPostTimeCache = rows.reduce((max, post) => Math.max(max, post.update_at), since);
  const roots = channelPosts.filter(post => rows.some(row => row.root_id === post.id));
  const posts: Record<string, Post> = {};
  for (const post of [...rows, ...roots]) {
    posts[post.id] = post;
  }
  return { posts, order: Object.keys(posts) };
});

const getPosts = jest.fn(async (_channelId: string, page = 0, perPage = 60) => {
  const pageRows = channelPosts
    .filter(post => !post.delete_at)
    .sort((a, b) => b.create_at - a.create_at)
    .slice(page * perPage, (page + 1) * perPage);
  const roots = channelPosts.filter(post => pageRows.some(row => row.root_id === post.id));
  return {
    posts: Object.fromEntries([...pageRows, ...roots].map(post => [post.id, post])),
    order: pageRows.map(post => post.id),
  };
});

jest.mock('@mattermost/client', () => ({
  Client4: jest.fn().mockImplementation(() => ({
    setUrl: jest.fn(),
    setToken: jest.fn(),
    getTeamByName: jest.fn().mockResolvedValue({ id: 'team-id', name: 'team' }),
    getTeam: jest.fn().mockResolvedValue({ id: 'team-id', name: 'team' }),
    getMe: jest.fn().mockResolvedValue({ id: 'me' }),
    getPostsSince: (channelId: string, since: number) => getPostsSince(channelId, since),
    getPosts: (channelId: string, page?: number, perPage?: number) =>
      getPosts(channelId, page, perPage),
  })),
}));

function makePost(n: number, overrides: Partial<Post> = {}): Post {
  const create_at = 1_000_000 + n * 10;
  return {
    id: `p${String(n).padStart(5, '0')}`,
    user_id: 'someone',
    channel_id: 'chan',
    root_id: '',
    message: `message ${n}`,
    create_at,
    update_at: create_at,
    edit_at: 0,
    delete_at: 0,
    original_id: '',
    ...overrides,
  } as Post;
}

const FROM_START = { ts: 1, ids: [] };

describe('readPostChanges over a window larger than the server cap', () => {
  const client = new MattermostClient({ url: 'https://example.com', token: 't', teamName: 'team' });

  beforeEach(async () => {
    getPostsSince.mockClear();
    getPosts.mockClear();
    lastPostTimeCache = undefined;
    await client.init();
  });

  // regression guard: the cursor used to jump to the highest update_at of the capped
  // rows, losing every post created after the last served row (b2b-dev_team: 893 of
  // 4125 posts over 60 days), and the next window came back empty from the cache
  it('reports every created post, flags the window partial, cursor covers the newest post', async () => {
    channelPosts = Array.from({ length: 2600 }, (_, n) => makePost(n));
    // an early post bumped late: its update_at is what used to become the cursor
    channelPosts[10] = { ...channelPosts[10], update_at: 1_000_000 + 2000 * 10 };

    const window = await client.readPostChanges({
      channelId: 'chan',
      cursor: FROM_START,
      includeSelf: true,
    });

    const created = window.changes.filter(change => change.event === 'created');
    expect(created).toHaveLength(2600);
    expect(new Set(created.map(change => change.post_id)).size).toBe(2600);
    expect(window.partial).toBe(true);
    expect(window.cursor).toBe(`${1_000_000 + 2599 * 10}:p02599`);
    expect(getPostsSince).toHaveBeenCalledTimes(1);
  });

  it('continues from the returned cursor even though the server cache answers empty', async () => {
    channelPosts = Array.from({ length: 1200 }, (_, n) => makePost(n));
    const first = await client.readPostChanges({
      channelId: 'chan',
      cursor: FROM_START,
      includeSelf: true,
    });
    // a new post resets the server cache, as on the live server
    channelPosts.push(makePost(1200));
    lastPostTimeCache = undefined;
    const [ts, ids] = first.cursor.split(':');
    const next = await client.readPostChanges({
      channelId: 'chan',
      cursor: { ts: Number(ts), ids: ids.split(',') },
      includeSelf: true,
    });
    expect(next.changes.map(change => change.post_id)).toEqual(['p01200']);
    expect(next.partial).toBeUndefined();
  });

  it('keeps the thread roots both endpoints add without double-reporting them', async () => {
    const root = makePost(0);
    channelPosts = [
      root,
      ...Array.from({ length: 1500 }, (_, n) => makePost(n + 1, { root_id: root.id })),
    ];
    channelPosts[0] = { ...root, update_at: channelPosts[1500].create_at };

    const window = await client.readPostChanges({
      channelId: 'chan',
      cursor: FROM_START,
      includeSelf: true,
    });

    expect(window.changes.filter(change => change.post_id === root.id)).toHaveLength(1);
    expect(window.changes).toHaveLength(1501);
  });

  it('stops paging at the window edge computed over order, not over thread roots', async () => {
    // an old root replied to on the first page must not end the scan early
    const oldRoot = makePost(0);
    channelPosts = [
      oldRoot,
      ...Array.from({ length: 1400 }, (_, n) =>
        makePost(n + 100, { root_id: n === 1399 ? oldRoot.id : '' }),
      ),
    ];
    const since = makePost(100).create_at - 1;
    const window = await client.readPostChanges({
      channelId: 'chan',
      cursor: { ts: since + 1, ids: [] },
      includeSelf: true,
    });
    expect(window.changes.filter(change => change.event === 'created')).toHaveLength(1400);
    expect(getPosts.mock.calls.length).toBe(Math.ceil(1400 / HISTORY_PAGE_SIZE) + 1);
  });

  it('reads a window under the cap with a single since request', async () => {
    channelPosts = Array.from({ length: 30 }, (_, n) => makePost(n));
    const window = await client.readPostChanges({
      channelId: 'chan',
      cursor: FROM_START,
      includeSelf: true,
    });
    expect(window.changes).toHaveLength(30);
    expect(window.partial).toBeUndefined();
    expect(getPostsSince).toHaveBeenCalledTimes(1);
    expect(getPosts).not.toHaveBeenCalled();
  });

  it('refuses a window past the page limit instead of cutting it', async () => {
    channelPosts = Array.from({ length: HISTORY_PAGE_SIZE * MAX_HISTORY_PAGES + 5 }, (_, n) =>
      makePost(n),
    );
    await expect(
      client.readPostChanges({ channelId: 'chan', cursor: FROM_START, includeSelf: true }),
    ).rejects.toThrow(/narrow --since/);
    expect(getPosts).toHaveBeenCalledTimes(MAX_HISTORY_PAGES);
  });

  it('places the baseline on the newest activity', async () => {
    channelPosts = Array.from({ length: 50 }, (_, n) => makePost(n));
    // the newest page sits behind real activity: an old post edited at the very end
    channelPosts[0] = { ...channelPosts[0], update_at: 9_000_000, edit_at: 9_000_000 };
    const window = await client.readPostChanges({ channelId: 'chan' });
    expect(window.baseline).toBe(true);
    expect(window.cursor).toBe('9000000:p00000');
  });
});
