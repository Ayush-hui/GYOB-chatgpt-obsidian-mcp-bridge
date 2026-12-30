import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeLinks, buildLinkIndex, parseLinks, rewriteInboundLinksToTarget, rewriteLinks } from '../src/links.js'

test('Rewrite wiki, Markdown and image links on moves and merges', () => {
  const moves = [
    ['[[Notes/Old#Proof|theorem]] and ![[Notes/Old^block]]', 'Index.md', 'Notes/Old.md', 'Archive/New.md',
      '[[Archive/New#Proof|theorem]] and ![[Archive/New^block]]'],
    ['[ref](../Notes/Old.md#part)', 'Study/Index.md', 'Notes/Old.md', 'Archive/New.md', '[ref](../Archive/New.md#part)'],
    ['![pic](../Assets/My%20Plot.png)', 'Study/Index.md', 'Assets/My Plot.png', 'Images/New Plot.png',
      '![pic](../Images/New%20Plot.png)'],
    ['[[Math/Algebra/Quadratic]]', 'Index.md', 'Math', 'Archive/Math', '[[Archive/Math/Algebra/Quadratic]]', true],
  ]
  for (const [input, source, from, to, expected, folder] of moves) {
    assert.equal(rewriteLinks(input, source, from, to, folder), expected, input)
  }

  // rewriteInboundLinksToTarget preserves aliases/anchors for merge
  {
    const idx = buildLinkIndex(['Patterns/Old.md', 'Patterns/Main.md', 'Questions/Q.md'])
    const out = rewriteInboundLinksToTarget(
      'See [[Patterns/Old#Rule|my alias]] and ![[Old]]',
      'Questions/Q.md',
      'Patterns/Old.md',
      'Patterns/Main.md',
      idx,
    )
    assert.equal(out, 'See [[Patterns/Main#Rule|my alias]] and ![[Patterns/Main]]')
  }
})

test('Ignore external links, similar names and code', () => {
  // does not rewrite external links, similarly named notes, or code blocks
  {
    const s = '[web](https://example.com/Notes/Old.md) [[Notes/Older]] `[[Notes/Old]]`\n```\n[[Notes/Old]]\n```'
    assert.equal(rewriteLinks(s, 'Index.md', 'Notes/Old.md', 'Archive/New.md'), s)
  }

  // parseLinks ignores fenced code blocks and inline code
  {
    const links = parseLinks('Real [[A]] `[[B]]`\n```md\n[[C]]\n```\nAlso [D](D.md)')
    assert.equal(links.length, 2)
    assert.equal(links[0].base, 'A')
    assert.equal(links[1].base, 'D.md')
  }
})

test('Resolve unique links and report missing or ambiguous targets', () => {
  // handles unique basename links and skips ambiguous links
  {
    const paths = ['Patterns/Unique.md', 'A/Dup.md', 'B/Dup.md', 'Questions/Q.md']
    const vaultIndex = buildLinkIndex(paths)
    const newPaths = ['Patterns/Renamed.md', 'A/Dup.md', 'B/Dup.md', 'Questions/Q.md']
    const newVaultIndex = buildLinkIndex(newPaths)

    const content = '[[Unique|alias]] and [[Dup]]'
    const out = rewriteLinks(content, 'Questions/Q.md', 'Patterns/Unique.md', 'Patterns/Renamed.md', {
      vaultIndex,
      newVaultIndex,
    })
    assert.equal(out, '[[Renamed|alias]] and [[Dup]]')

    // Moving one ambiguous note must NOT rewrite bare [[Dup]]
    const ambOut = rewriteLinks('[[Dup]]', 'Questions/Q.md', 'A/Dup.md', 'A/Moved.md', {
      vaultIndex,
      newVaultIndex: buildLinkIndex(['Patterns/Unique.md', 'A/Moved.md', 'B/Dup.md', 'Questions/Q.md']),
    })
    assert.equal(ambOut, '[[Dup]]')
  }

  // analyzeLinks reports outgoing, backlinks, unresolved, and ambiguous
  {
    const notes = new Map([
      ['Q1.md', '[[Concepts/Limit]] [[Missing]] [[Dup]] [ext](https://example.com)'],
      ['Concepts/Limit.md', '# Limit'],
      ['A/Dup.md', 'a'],
      ['B/Dup.md', 'b'],
    ])
    const res = analyzeLinks(notes, [...notes.keys()])
    assert.equal(res.outgoing.length, 1)
    assert.equal(res.outgoing[0].to, 'Concepts/Limit.md')
    assert.equal(res.backlinks.length, 1)
    assert.equal(res.backlinks[0].from, 'Q1.md')
    assert.equal(res.unresolved.length, 1)
    assert.equal(res.unresolved[0].target, 'Missing')
    assert.equal(res.ambiguous.length, 1)
    assert.deepEqual(res.ambiguous[0].candidates, ['A/Dup.md', 'B/Dup.md'])
  }
})
