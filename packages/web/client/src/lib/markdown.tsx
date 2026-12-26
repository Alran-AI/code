/**
 * Markdown as React elements. Nothing is inserted as HTML except highlighted
 * code, which the highlighter escapes; raw HTML in a message is shown as text.
 */
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { marked, type Token, type Tokens } from 'marked';
import { memo, useMemo, type ReactNode } from 'react';

import { CopyButton } from '../ui/components.tsx';

for (const [name, language] of Object.entries({
  bash, c, css, diff, go, java, javascript, json, markdown, python, rust, sql, typescript, xml, yaml,
})) {
  hljs.registerLanguage(name, language);
}

const MAX_HIGHLIGHT = 60_000;

export const Code = memo(function Code({ code, language }: { code: string; language?: string }) {
  const name = language?.split(/\s/u)[0]?.toLowerCase() ?? '';
  const html = useMemo(
    () =>
      name && hljs.getLanguage(name) && code.length < MAX_HIGHLIGHT
        ? hljs.highlight(code, { language: name, ignoreIllegals: true }).value
        : undefined,
    [code, name],
  );
  return (
    <div className="code">
      <div className="code__bar">
        <span>{name || 'text'}</span>
        <CopyButton text={code} label="Copy code" />
      </div>
      <pre tabIndex={0}>
        {html === undefined ? <code>{code}</code> : <code dangerouslySetInnerHTML={{ __html: html }} />}
      </pre>
    </div>
  );
});

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const decode = (text: string): string => text.replaceAll(/&(amp|lt|gt|quot|#39);/gu, (entity) => ENTITIES[entity]!);
const safeLink = (href: string): boolean => /^(https?:|mailto:)/iu.test(href);

function inline(tokens: Token[] | undefined): ReactNode {
  return tokens?.map((token, index) => {
    switch (token.type) {
      case 'strong':
        return <strong key={index}>{inline(token.tokens)}</strong>;
      case 'em':
        return <em key={index}>{inline(token.tokens)}</em>;
      case 'del':
        return <del key={index}>{inline(token.tokens)}</del>;
      case 'codespan':
        return <code key={index}>{decode((token as Tokens.Codespan).text)}</code>;
      case 'br':
        return <br key={index} />;
      case 'link': {
        const link = token as Tokens.Link;
        return safeLink(link.href) ? (
          <a key={index} href={link.href} target="_blank" rel="noreferrer noopener">
            {inline(link.tokens)}
          </a>
        ) : (
          <span key={index}>{inline(link.tokens)}</span>
        );
      }
      case 'image': {
        // Nothing is loaded from elsewhere: a picture in a message is a link.
        const image = token as Tokens.Image;
        return safeLink(image.href) ? (
          <a key={index} href={image.href} target="_blank" rel="noreferrer noopener">
            {image.text || image.href}
          </a>
        ) : (
          <span key={index}>{image.text}</span>
        );
      }
      case 'checkbox':
        return null;
      default: {
        const text = token as Tokens.Text;
        return text.tokens ? (
          <span key={index}>{inline(text.tokens)}</span>
        ) : (
          decode('text' in text ? text.text : token.raw)
        );
      }
    }
  });
}

function blocks(tokens: Token[]): ReactNode {
  return tokens.map((token, index) => {
    switch (token.type) {
      case 'space':
      case 'def':
        return null;
      case 'code': {
        const code = token as Tokens.Code;
        return <Code key={index} code={code.text} {...(code.lang ? { language: code.lang } : {})} />;
      }
      case 'heading': {
        const Tag = `h${Math.min(6, (token as Tokens.Heading).depth + 1)}` as 'h2';
        return <Tag key={index}>{inline(token.tokens)}</Tag>;
      }
      case 'hr':
        return <hr key={index} />;
      case 'blockquote':
        return <blockquote key={index}>{blocks((token as Tokens.Blockquote).tokens)}</blockquote>;
      case 'list': {
        const list = token as Tokens.List;
        const Tag = list.ordered ? 'ol' : 'ul';
        return (
          <Tag key={index} {...(list.ordered && list.start !== 1 ? { start: Number(list.start) } : {})}>
            {list.items.map((item, at) => (
              <li key={at} className={item.task ? 'task' : undefined}>
                {item.task && <input type="checkbox" checked={Boolean(item.checked)} readOnly aria-label="Done" />}
                {blocks(item.tokens)}
              </li>
            ))}
          </Tag>
        );
      }
      case 'table': {
        const table = token as Tokens.Table;
        return (
          <div className="table-scroll" key={index} tabIndex={0}>
            <table>
              <thead>
                <tr>
                  {table.header.map((cell, at) => (
                    <th key={at}>{inline(cell.tokens)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {table.rows.map((row, line) => (
                  <tr key={line}>
                    {row.map((cell, at) => (
                      <td key={at}>{inline(cell.tokens)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case 'paragraph':
        return <p key={index}>{inline(token.tokens)}</p>;
      case 'text': {
        const text = token as Tokens.Text;
        return <span key={index}>{text.tokens ? inline(text.tokens) : decode(text.text)}</span>;
      }
      case 'html':
        return <p key={index}>{token.raw}</p>;
      default:
        return <span key={index}>{inline([token])}</span>;
    }
  });
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const tokens = useMemo(() => marked.lexer(text, { gfm: true }), [text]);
  return <div className="md">{blocks(tokens)}</div>;
});
