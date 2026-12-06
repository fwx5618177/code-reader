import { Slice } from 'prosemirror-model';
import { Plugin, PluginKey } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { imageEmbeds, imageFilesOf, importNoteImages } from '../../lib/knowledge/note-images';
import { parseContent } from '../../lib/markdown/parser';
import { ipcErrorMessage } from '../../lib/utils/ipc-error';
import { insertMarkdown } from './plugin-markdown';

const imageInsertion = new PluginKey<ReadonlyMap<number, number>>('noteImageInsertion');

interface Insertion {
  id: number;
  position?: number;
}

/** 附件写回期间用事务映射插入点，切换光标或继续打字都不会移走图片。 */
export function createNoteImageInput(reportError: (error: string) => void): Plugin {
  let sequence = 0;
  let queue = Promise.resolve();

  function insertImages(view: EditorView, files: File[], position: number, pasteText = ''): void {
    const { doc, schema } = view.state;
    const at = doc.resolve(position);
    if (at.parent.type.spec.code ||
        (doc.firstChild?.type === schema.nodes.front_matter && position < doc.firstChild.nodeSize)) {
      reportError('请在正文段落中插入图片。');
      return;
    }
    reportError('');
    let transaction = view.state.tr;
    if (pasteText.trim()) {
      transaction = insertMarkdown(view.state, pasteText) ?? transaction;
      position = transaction.selection.to;
    }
    const id = ++sequence;
    view.dispatch(transaction.setMeta(imageInsertion, { id, position } satisfies Insertion));
    queue = queue.then(async () => {
      if (view.isDestroyed) return;
      try {
        const targets = await importNoteImages(files);
        if (view.isDestroyed) return;
        const to = imageInsertion.getState(view.state)?.get(id);
        if (to === undefined) return;
        const content = parseContent(imageEmbeds(targets), 'markdown').content;
        view.dispatch(view.state.tr.replaceRange(to, to, new Slice(content, 0, 0))
          .setMeta(imageInsertion, { id } satisfies Insertion));
      } catch (error) {
        if (view.isDestroyed) return;
        view.dispatch(view.state.tr.setMeta(imageInsertion, { id } satisfies Insertion));
        reportError(`图片未插入：${ipcErrorMessage(error)}`);
      }
    });
  }

  return new Plugin<ReadonlyMap<number, number>>({
    key: imageInsertion,
    state: {
      init: () => new Map(),
      apply(transaction, previous) {
        const update = transaction.getMeta(imageInsertion) as Insertion | undefined;
        if (!update && (!transaction.docChanged || !previous.size)) return previous;
        const positions = new Map([...previous].map(([id, pos]) => [id, transaction.mapping.map(pos)]));
        if (update?.position !== undefined) positions.set(update.id, update.position);
        else if (update) positions.delete(update.id);
        return positions;
      },
    },
    props: {
      handlePaste(view, event) {
        if (!view.editable || !event.clipboardData) return false;
        const files = imageFilesOf(event.clipboardData);
        if (!files.length) return false;
        try {
          insertImages(view, files, view.state.selection.to, event.clipboardData.getData('text/plain'));
        } catch (error) {
          reportError(`图片未插入：${ipcErrorMessage(error)}`);
        }
        return true;
      },
      handleDrop(view, event, _slice, moved) {
        if (!view.editable || moved || !event.dataTransfer) return false;
        const files = imageFilesOf(event.dataTransfer);
        if (!files.length) return false;
        const position = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? view.state.selection.to;
        insertImages(view, files, position);
        return true;
      },
    },
  });
}
