"""노션 페이지(Notion-flavored Markdown) → 약사피셜 정리본 공개 페이지(guide/<slug>.html)

노션의 '웹에 게시'와 상관없이 항상 열리도록, 정리본 내용을 이 사이트에 정적 페이지로 올린다.
사용: python3 scripts/notion_to_guide.py <원문.md> <slug> "<제목>" [이미지 매핑 JSON]
  - 원문.md: 노션 fetch 결과의 <content> 안쪽 텍스트
  - 이미지 매핑: {"notion-file-block://…": "guide/img/파일.png"} (없으면 이미지 자리에 안내 문구)
"""
import html
import json
import re
import sys


def inline(text):
    t = text
    # 노션 이스케이프 해제 (\~ \_ \< \> \* 등)
    t = re.sub(r'\\([~_<>*\[\]()#`|\\-])', lambda m: '\x00' + m.group(1) + '\x01', t)
    # 이미 들어 있는 허용 태그(<b>,<i>,<br />,<u>,<s>)는 살리고 나머지는 이스케이프
    t = html.escape(t, quote=False)
    t = re.sub(r'&lt;(/?)(b|i|u|s|strong|em)&gt;', r'<\1\2>', t)
    t = re.sub(r'&lt;br\s*/?&gt;', '<br>', t)
    # 링크 [텍스트](주소)
    t = re.sub(r'\[([^\]]+)\]\((https?://[^)\s]+)\)',
               lambda m: f'<a href="{m.group(2)}" target="_blank" rel="noopener">{m.group(1)}</a>', t)
    # 맨 주소도 링크로 (이미 a 태그 안에 있는 것 제외)
    t = re.sub(r'(?<!href=")(?<!">)(https?://[^\s<]+)',
               lambda m: f'<a href="{m.group(1)}" target="_blank" rel="noopener">{m.group(1)}</a>', t)
    t = t.replace('\x00', '').replace('\x01', '')
    return t


def convert(src, images):
    out = []
    lines = src.split('\n')
    i = 0
    list_stack = []  # 열린 목록 태그

    def close_lists(level=0):
        while len(list_stack) > level:
            out.append(f'</{list_stack.pop()}>')

    while i < len(lines):
        raw = lines[i]
        line = raw.rstrip()
        s = line.strip()

        # HTML 표 블록 그대로 (셀 안 내용만 인라인 변환)
        if s.startswith('<table'):
            close_lists()
            block = []
            while i < len(lines):
                block.append(lines[i])
                if lines[i].strip().startswith('</table>'):
                    break
                i += 1
            tb = '\n'.join(block)
            tb = re.sub(r'<colgroup>.*?</colgroup>', '', tb, flags=re.S)
            header = 'header-row="true"' in block[0]
            rows = re.findall(r'<tr>(.*?)</tr>', tb, flags=re.S)
            h = ['<div class="tbl"><table>']
            for ri, row in enumerate(rows):
                cells = re.findall(r'<td>(.*?)</td>', row, flags=re.S)
                tag = 'th' if header and ri == 0 else 'td'
                h.append('<tr>' + ''.join(f'<{tag}>{inline(c.strip())}</{tag}>' for c in cells) + '</tr>')
            h.append('</table></div>')
            out.append('\n'.join(h))
            i += 1
            continue

        # 마크다운 표 (| a | b |)
        if s.startswith('|') and i + 1 < len(lines) and re.match(r'^\|\s*-', lines[i + 1].strip()):
            close_lists()
            head = [c.strip() for c in s.strip('|').split('|')]
            i += 2
            body = []
            while i < len(lines) and lines[i].strip().startswith('|'):
                body.append([c.strip() for c in lines[i].strip().strip('|').split('|')])
                i += 1
            h = ['<div class="tbl"><table>', '<tr>' + ''.join(f'<th>{inline(c)}</th>' for c in head) + '</tr>']
            for r in body:
                h.append('<tr>' + ''.join(f'<td>{inline(c)}</td>' for c in r) + '</tr>')
            h.append('</table></div>')
            out.append('\n'.join(h))
            continue

        if not s or s in ('<p />', '<p> </p>'):
            close_lists()
            i += 1
            continue

        m = re.match(r'^<image source="([^"]+)"\s*/>$', s)
        if m:
            close_lists()
            src_url = m.group(1)
            if src_url in images:
                out.append(f'<figure><img src="/{images[src_url]}" alt="" loading="lazy"></figure>')
            i += 1
            continue

        m = re.match(r'^<bookmark source="([^"]+)"\s*/>$', s)
        if m:
            close_lists()
            u = m.group(1)
            out.append(f'<p class="bm"><a href="{html.escape(u)}" target="_blank" rel="noopener">🔗 {html.escape(u)}</a></p>')
            i += 1
            continue

        # 여러 줄 <h2> / <p> 블록
        m = re.match(r'^<(h2|h3|p)>$', s)
        if m:
            tag = m.group(1)
            buf = []
            i += 1
            while i < len(lines) and lines[i].strip() != f'</{tag}>':
                buf.append(lines[i].strip())
                i += 1
            i += 1
            close_lists()
            out.append(f'<{tag}>{inline(" ".join(buf))}</{tag}>')
            continue

        if s == '---':
            close_lists()
            out.append('<hr>')
            i += 1
            continue

        m = re.match(r'^(#{1,4})\s+(.*)$', s)
        if m:
            close_lists()
            lvl = min(len(m.group(1)) + 0, 4)
            lvl = 2 if lvl <= 2 else 3
            out.append(f'<h{lvl}>{inline(m.group(2))}</h{lvl}>')
            i += 1
            continue

        if s.startswith('>'):
            close_lists()
            out.append(f'<blockquote>{inline(s.lstrip("> ").strip())}</blockquote>')
            i += 1
            continue

        m = re.match(r'^(\s*)([-*]|\d+\.)\s+(\[[ xX]\]\s+)?(.*)$', raw)
        if m and (m.group(2) in '-*' or re.match(r'^\s*\d+\.\s', raw)):
            level = len(m.group(1)) // 2 + 1
            kind = 'ul' if m.group(2) in '-*' else 'ol'
            while len(list_stack) > level:
                out.append(f'</{list_stack.pop()}>')
            while len(list_stack) < level:
                list_stack.append(kind)
                out.append(f'<{kind}>')
            box = '☐ ' if m.group(3) and m.group(3).strip() == '[ ]' else ('☑ ' if m.group(3) else '')
            out.append(f'<li>{box}{inline(m.group(4))}</li>')
            i += 1
            continue

        close_lists()
        out.append(f'<p>{inline(s)}</p>')
        i += 1

    close_lists()
    return '\n'.join(out)


PAGE = """<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{title} · 명훈약사 정리본</title>
  <meta property="og:title" content="{title}" />
  <meta property="og:description" content="명훈약사(@yaksa_mh) 정리본" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link href="https://fonts.googleapis.com/css2?family=Noto+Sans+KR:wght@400;500;700&display=swap" rel="stylesheet" />
  <style>
    *, *::before, *::after {{ box-sizing: border-box; margin: 0; padding: 0; }}
    :root {{ --bg: #faf8f3; --card: #ffffff; --text: #23261c; --sub: #6b6f60; --line: rgba(0,0,0,0.10); --accent-hex: #1D9E75; --accent: 29, 158, 117; }}
    @media (prefers-color-scheme: dark) {{ :root {{ --bg: #1c1c1a; --card: #252523; --text: #e8e7e2; --sub: #a8a7a2; --line: rgba(255,255,255,0.12); }} }}
    body {{ background: var(--bg); color: var(--text); font-family: 'Noto Sans KR', sans-serif; line-height: 1.8; font-size: 16px; }}
    main {{ max-width: 760px; margin: 0 auto; padding: 28px 16px 64px; }}
    .brand {{ font-size: 13px; color: var(--accent-hex); font-weight: 700; letter-spacing: 0.5px; }}
    h1 {{ font-size: 24px; line-height: 1.4; margin: 6px 0 20px; }}
    article {{ background: var(--card); border: 0.5px solid var(--line); border-radius: 14px; padding: 24px 20px; }}
    article h2 {{ font-size: 19px; margin: 28px 0 10px; color: var(--accent-hex); }}
    article h3 {{ font-size: 16.5px; margin: 20px 0 8px; }}
    article p {{ margin: 6px 0; }}
    article ul, article ol {{ padding-left: 22px; margin: 6px 0; }}
    article li {{ margin: 3px 0; }}
    article blockquote {{ border-left: 3px solid var(--accent-hex); background: rgba(var(--accent), 0.08); padding: 10px 14px; margin: 10px 0; border-radius: 0 8px 8px 0; }}
    article hr {{ border: 0; border-top: 0.5px solid var(--line); margin: 22px 0; }}
    article a {{ color: var(--accent-hex); word-break: break-all; }}
    article figure {{ margin: 12px 0; }}
    article img {{ max-width: 100%; height: auto; border-radius: 8px; border: 0.5px solid var(--line); }}
    .bm {{ font-size: 14px; }}
    .tbl {{ overflow-x: auto; margin: 10px 0; -webkit-overflow-scrolling: touch; }}
    table {{ border-collapse: collapse; font-size: 14px; min-width: 100%; }}
    th, td {{ border: 0.5px solid var(--line); padding: 8px 10px; vertical-align: top; text-align: left; min-width: 110px; }}
    th {{ background: rgba(var(--accent), 0.08); }}
    footer {{ margin-top: 22px; text-align: center; font-size: 13px; color: var(--sub); }}
    footer a {{ color: var(--accent-hex); }}
  </style>
</head>
<body>
<main>
  <div class="brand">명훈약사 정리본</div>
  <h1>{title}</h1>
  <article>
{body}
  </article>
  <footer>약사 최명훈 · <a href="https://www.instagram.com/yaksa_mh/" target="_blank" rel="noopener">Instagram @yaksa_mh</a></footer>
</main>
</body>
</html>
"""


if __name__ == '__main__':
    src_path, slug, title = sys.argv[1], sys.argv[2], sys.argv[3]
    images = json.load(open(sys.argv[4], encoding='utf-8')) if len(sys.argv) > 4 else {}
    body = convert(open(src_path, encoding='utf-8').read(), images)
    open(f'guide/{slug}.html', 'w', encoding='utf-8').write(PAGE.format(title=html.escape(title), body=body))
    print(f'guide/{slug}.html')
