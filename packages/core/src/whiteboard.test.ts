import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyWhiteboardOps,
  domainOfUrl,
  emptyWhiteboard,
  layoutFlow,
  mergeWhiteboards,
  normalizeWhiteboard,
  parseMermaidFlowchart,
  parseVideoEmbed,
  sanitizeMediaUrl,
  summarizeWhiteboard,
  type Whiteboard,
} from './whiteboard.js';

const ctx = (now = 1000): { now: number; by: 'ai'; newId: () => string } => {
  let i = 0;
  return { now, by: 'ai', newId: () => `id${++i}` };
};

describe('mermaid flowchart parser', () => {
  it('reads direction, shapes, labels and chains', () => {
    const f = parseMermaidFlowchart(`flowchart LR
      A([Start]) --> B{Eingeloggt?}
      B -- ja --> C[Dashboard]
      B -->|nein| D["Login (Formular)"] --> E[(DB)]
      C -.-> E
      %% comment
      classDef x fill:#fff
    `);
    assert.equal(f.direction, 'LR');
    assert.deepEqual(
      f.nodes.map((n) => [n.ref, n.text, n.shape]),
      [
        ['A', 'Start', 'pill'],
        ['B', 'Eingeloggt?', 'diamond'],
        ['C', 'Dashboard', 'rect'],
        ['D', 'Login (Formular)', 'rect'],
        ['E', 'DB', 'cylinder'],
      ],
    );
    assert.deepEqual(f.edges, [
      { from: 'A', to: 'B' },
      { from: 'B', to: 'C', label: 'ja' },
      { from: 'B', to: 'D', label: 'nein' },
      { from: 'D', to: 'E' },
      { from: 'C', to: 'E', style: 'dashed' },
    ]);
  });

  it('handles &, undirected links, compact arrows and subgraphs', () => {
    const f = parseMermaidFlowchart(`graph TD
      subgraph app [Acme App]
        UI-->API
      end
      API --- DB; X & Y --> UI
      A1-.->B1
    `);
    assert.equal(f.direction, 'TB');
    assert.deepEqual(f.groups, [{ title: 'Acme App', refs: ['UI', 'API'] }]);
    assert.ok(f.edges.some((e) => e.from === 'API' && e.to === 'DB' && e.arrow === 'none'));
    assert.ok(f.edges.some((e) => e.from === 'X' && e.to === 'UI'));
    assert.ok(f.edges.some((e) => e.from === 'Y' && e.to === 'UI'));
    assert.ok(f.edges.some((e) => e.from === 'A1' && e.to === 'B1' && e.style === 'dashed'));
  });
});

describe('layout', () => {
  it('layers a flow top to bottom and survives cycles', () => {
    const items = ['a', 'b', 'c', 'd'].map((id) => ({ id, w: 100, h: 50 }));
    const pos = layoutFlow(items, [
      { from: 'a', to: 'b' },
      { from: 'a', to: 'c' },
      { from: 'b', to: 'd' },
      { from: 'c', to: 'd' },
      { from: 'd', to: 'a' },
    ]);
    assert.ok(pos.get('a')!.y < pos.get('b')!.y);
    assert.equal(pos.get('b')!.y, pos.get('c')!.y);
    assert.ok(pos.get('d')!.y > pos.get('b')!.y);
    assert.notEqual(pos.get('b')!.x, pos.get('c')!.x);
  });
});

describe('applyWhiteboardOps', () => {
  it('adds a titled mermaid diagram right of existing content', () => {
    const base: Whiteboard = {
      ...emptyWhiteboard(),
      nodes: [{ id: 'u1', type: 'note', x: 0, y: 0, w: 200, h: 120, text: 'Hi', createdBy: 'user', createdAt: 1, updatedAt: 1 }],
    };
    const { board, result } = applyWhiteboardOps(base, { title: 'Ablauf', mermaid: 'graph TD\nA-->B\nB-->C' }, ctx());
    assert.equal(result.ok, true);
    assert.equal(board.nodes.length, 5); // user note + frame + 3 shapes
    assert.equal(board.edges.length, 2);
    const frame = board.nodes.find((n) => n.type === 'frame')!;
    assert.equal(frame.text, 'Ablauf');
    assert.ok(frame.x > 200);
    for (const n of board.nodes.filter((x) => x.type === 'shape')) {
      assert.ok(n.x >= frame.x && n.x + n.w <= frame.x + frame.w);
      assert.equal(n.createdBy, 'ai');
    }
  });

  it('connects refs to existing ids, updates and deletes with tombstones', () => {
    const first = applyWhiteboardOps(emptyWhiteboard(), { nodes: [{ ref: 'a', text: 'A' }] }, ctx(10));
    const aId = first.result.refs['a']!;
    const second = applyWhiteboardOps(
      first.board,
      { nodes: [{ ref: 'b', text: 'B' }], edges: [{ from: aId, to: 'b', label: 'weiter' }] },
      { now: 20, by: 'ai', newId: () => 'b-or-edge-' + Math.random() },
    );
    assert.equal(second.board.edges.length, 1);
    assert.equal(second.board.edges[0]!.label, 'weiter');
    const third = applyWhiteboardOps(second.board, { update: [{ id: aId, text: 'A2', color: 'green' }], deleteIds: [second.result.refs['b']!] }, ctx(30));
    assert.equal(third.board.nodes.length, 1);
    assert.equal(third.board.nodes[0]!.text, 'A2');
    assert.equal(third.board.edges.length, 0);
    assert.ok(third.board.deleted[second.result.refs['b']!]);
    assert.ok(third.result.deleted.length >= 2);
  });

  it('reports nothing changed', () => {
    const r = applyWhiteboardOps(emptyWhiteboard(), {}, ctx());
    assert.equal(r.result.ok, false);
  });

  it('summarizes for the AI', () => {
    const { board } = applyWhiteboardOps(emptyWhiteboard(), { title: 'Übersicht', nodes: [{ text: 'x'.repeat(300) }] }, ctx());
    const s = summarizeWhiteboard(board, '/p');
    assert.equal(s.counts.nodes, 2);
    const note = s.nodes.find((n) => n.type === 'note')!;
    assert.ok(note.text.endsWith('…'));
    assert.ok(note.frame);
  });
});

describe('mergeWhiteboards', () => {
  it('is last-write-wins per item and honours tombstones', () => {
    const n = (id: string, text: string, updatedAt: number) => ({ id, type: 'note' as const, x: 0, y: 0, w: 100, h: 100, text, createdBy: 'user' as const, createdAt: 0, updatedAt });
    const a: Whiteboard = { version: 1, nodes: [n('1', 'old', 1), n('2', 'keep', 1)], edges: [], deleted: {}, updatedAt: 5 };
    const b: Whiteboard = { version: 1, nodes: [n('1', 'new', 3), n('3', 'remote', 2)], edges: [], deleted: { '2': 4 }, updatedAt: 6 };
    const { merged, changedA, changedB } = mergeWhiteboards(a, b);
    assert.deepEqual(merged.nodes.map((x) => [x.id, x.text]), [['1', 'new'], ['3', 'remote']]);
    assert.equal(changedA, true);
    assert.equal(changedB, false);
    const again = mergeWhiteboards(merged, b);
    assert.equal(again.changedA, false);
  });

  it('normalizes junk input', () => {
    const w = normalizeWhiteboard({ nodes: [{ id: 'a', type: 'bogus', x: 'no' }, { nope: 1 }], edges: [{ id: 'e', from: 'a', to: 'missing' }] });
    assert.equal(w.nodes.length, 1);
    assert.equal(w.nodes[0]!.type, 'note');
    assert.equal(w.edges.length, 0);
  });
});

describe('sections overview', () => {
  it('lays out titled sections side by side with cards and a diagram', () => {
    let seq = 0;
    const { board, result } = applyWhiteboardOps(
      emptyWhiteboard(),
      {
        title: 'App-Übersicht',
        sections: [
          { title: 'Frontend', color: 'blue', items: ['# React\n- Vite', { text: 'Router', ref: 'router' }] },
          { title: 'Backend', color: 'green', mermaid: 'graph TD\napi[API]-->db[(DB)]' },
          { title: 'Offene Punkte', items: ['a', 'b', 'c', 'd'] },
        ],
        edges: [{ from: 'router', to: 'api', label: 'REST' }],
      },
      { now: 1, by: 'ai', newId: () => `id${++seq}` },
    );
    assert.equal(result.ok, true);
    const frames = board.nodes.filter((n) => n.type === 'frame');
    const titles = frames.map((f) => f.text);
    assert.deepEqual(titles.slice(0, 4), ['App-Übersicht', 'Frontend', 'Backend', 'Offene Punkte']);
    const [, fe, be, op] = frames;
    assert.ok(fe!.x + fe!.w < be!.x && be!.x + be!.w < op!.x, 'sections side by side');
    assert.equal(fe!.y, be!.y);
    assert.equal(fe!.h, op!.h, 'row has equal heights');
    // cards sit inside their section
    const cards = board.nodes.filter((n) => n.type !== 'frame');
    for (const c of cards) assert.ok(frames.slice(1).some((f) => c.x >= f.x && c.x + c.w <= f.x + f.w && c.y >= f.y && c.y + c.h <= f.y + f.h));
    // 4 cards → 2 columns
    const opCards = cards.filter((c) => c.x >= op!.x);
    assert.equal(new Set(opCards.map((c) => c.x)).size, 2);
    // cross-section edge resolved via item ref + mermaid ref
    assert.ok(board.edges.some((e) => e.from === result.refs['router'] && e.to === result.refs['api'] && e.label === 'REST'));
    assert.equal(board.edges.length, 2);
  });
});

describe('media cards (image, video, link)', () => {
  it('sanitizes media URLs and converts local paths to file://', () => {
    assert.equal(sanitizeMediaUrl('https://example.com/a.png'), 'https://example.com/a.png');
    assert.equal(sanitizeMediaUrl('data:image/png;base64,abc'), 'data:image/png;base64,abc');
    assert.equal(sanitizeMediaUrl('/home/dev/projects/video.mp4'), 'file:///home/dev/projects/video.mp4');
    assert.equal(sanitizeMediaUrl('C:\\videos\\reel.mp4'), 'file:///C:/videos/reel.mp4');
    assert.equal(sanitizeMediaUrl('javascript:alert(1)'), undefined);
    assert.equal(domainOfUrl('https://www.tiktok.com/@example/video/123'), 'tiktok.com');
  });

  it('detects direct, YouTube, Vimeo and TikTok video embeds', () => {
    assert.deepEqual(parseVideoEmbed('https://cdn.example.com/reel.mp4'), { kind: 'direct', src: 'https://cdn.example.com/reel.mp4' });
    assert.deepEqual(parseVideoEmbed('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), { kind: 'youtube', embedUrl: 'https://www.youtube.com/embed/dQw4w9WgXcQ' });
    assert.deepEqual(parseVideoEmbed('https://youtu.be/dQw4w9WgXcQ'), { kind: 'youtube', embedUrl: 'https://www.youtube.com/embed/dQw4w9WgXcQ' });
    assert.deepEqual(parseVideoEmbed('https://vimeo.com/123456789'), { kind: 'vimeo', embedUrl: 'https://player.vimeo.com/video/123456789' });
    assert.deepEqual(parseVideoEmbed('https://www.tiktok.com/@example/video/987'), { kind: 'tiktok', url: 'https://www.tiktok.com/@example/video/987' });
  });

  it('adds and summarizes image, video and link nodes via applyWhiteboardOps and sections', () => {
    const { board, result } = applyWhiteboardOps(
      emptyWhiteboard(),
      {
        title: 'Social Media Kampagne',
        sections: [
          {
            title: 'Assets',
            color: 'purple',
            items: [
              { ref: 'thumb', type: 'image', url: 'https://example.com/thumb.png', title: 'Cover' },
              { ref: 'vid', type: 'video', url: 'https://example.com/launch.mp4', title: 'Launch Reel', poster: 'https://example.com/poster.jpg', text: 'Hook 0-2s' },
              { ref: 'post', type: 'link', url: 'https://tiktok.com/@example/video/123', title: 'TikTok Post', text: 'Viral Hook' },
            ],
          },
        ],
      },
      ctx(2000),
    );
    assert.equal(result.ok, true);
    const summary = summarizeWhiteboard(board, '/workspace/social-campaign');
    const img = summary.nodes.find((n) => n.type === 'image');
    const vid = summary.nodes.find((n) => n.type === 'video');
    const lnk = summary.nodes.find((n) => n.type === 'link');
    assert.equal(img?.url, 'https://example.com/thumb.png');
    assert.equal(img?.title, 'Cover');
    assert.equal(vid?.poster, 'https://example.com/poster.jpg');
    assert.ok((vid?.h ?? 0) >= 200);
    assert.equal(lnk?.url, 'https://tiktok.com/@example/video/123');
    assert.equal(lnk?.title, 'TikTok Post');
  });
});

describe('whiteboard parity features', () => {
  const ctx = () => {
    let i = 0;
    return { now: 1000, by: 'ai' as const, newId: () => `id${++i}` };
  };
  it('tables, svg drawings, text sizes, extra shapes and pen lines', () => {
    const { board, result } = applyWhiteboardOps(
      emptyWhiteboard(),
      {
        nodes: [
          { ref: 't', table: [['Plan', 'Preis'], ['Pro', '20 €']] },
          { ref: 's', svg: '<svg xmlns="http://www.w3.org/2000/svg" onload="x()"><script>alert(1)</script><circle r="4"/></svg>' },
          { ref: 'h', type: 'text', text: 'Titel', size: 'title' },
          { ref: 'd', type: 'shape', shape: 'database', text: 'DB' },
          { ref: 'p', type: 'shape', shape: 'person', text: 'Nutzer' },
          { ref: 'pen', type: 'draw', points: [0, 0, 50, 10, 100, 0], strokeWidth: 4 },
        ],
        edges: [{ from: 'p', to: 'd', fromSide: 'right', toSide: 'left', label: 'liest' }],
      },
      ctx(),
    );
    const by = (r: string) => board.nodes.find((n) => n.id === result.refs[r])!;
    assert.match(by('t').text, /\| Plan \| Preis \|\n\| --- \| --- \|\n\| Pro \| 20 € \|/);
    assert.equal(by('s').type, 'image');
    assert.ok(by('s').url!.startsWith('data:image/svg+xml'));
    assert.ok(!decodeURIComponent(by('s').url!).includes('script') && !decodeURIComponent(by('s').url!).includes('onload'));
    assert.equal(by('h').fontSize, 36);
    assert.equal(by('d').shape, 'cylinder');
    assert.equal(by('p').shape, 'person');
    assert.deepEqual(by('pen').points, [0, 0, 50, 10, 100, 0]);
    assert.equal(board.edges[0]!.fromSide, 'right');
    const round = normalizeWhiteboard(JSON.parse(JSON.stringify(board)));
    assert.equal(round.nodes.find((n) => n.type === 'draw')!.strokeWidth, 4);
    assert.equal(round.edges[0]!.toSide, 'left');
  });
  it('locked items cannot be moved or deleted until unlocked', () => {
    const c = ctx();
    let { board, result } = applyWhiteboardOps(emptyWhiteboard(), { nodes: [{ ref: 'a', text: 'fest', locked: true, x: 0, y: 0 }], layout: 'none' }, c);
    const id = result.refs['a']!;
    board = applyWhiteboardOps(board, { update: [{ id, x: 500 }], deleteIds: [id] }, c).board;
    assert.equal(board.nodes[0]!.x, 0);
    board = applyWhiteboardOps(board, { update: [{ id, locked: false, x: 500 }] }, c).board;
    assert.equal(board.nodes[0]!.x, 500);
    assert.equal(board.nodes[0]!.locked, undefined);
  });
});
