import { ItemView, Modal, Setting, type WorkspaceLeaf, type App } from 'obsidian';
import { buildPathTree, type TreeNode } from '../core/path-tree';
import { formatBytes } from '../core/bytes';
import type { RemoteFile } from '../types';

export class PlanModal extends Modal {
  private answer: (ok: boolean) => void = () => undefined;
  constructor(
    app: App,
    private readonly heading: string,
    private readonly lines: string[],
  ) {
    super(app);
  }
  ask(): Promise<boolean> {
    return new Promise((resolve) => {
      this.answer = resolve;
      this.open();
    });
  }
  override onOpen() {
    this.titleEl.setText(this.heading);
    this.contentEl.createEl('pre', { text: this.lines.join('\n') });
    new Setting(this.contentEl)
      .addButton((b) =>
        b.setButtonText('Cancel').onClick(() => {
          this.close();
        }),
      )
      .addButton((b) =>
        b
          .setCta()
          .setButtonText('Apply')
          .onClick(() => {
            this.answer(true);
            this.close();
          }),
      );
  }
  override onClose() {
    this.answer(false);
    this.contentEl.empty();
  }
}

export interface CatalogEntry {
  file: RemoteFile;
  local: boolean;
}
export const CLOUD_VIEW = 'geode-drive-files';
export class CloudFilesView extends ItemView {
  private archived = false;
  constructor(
    leaf: WorkspaceLeaf,
    private readonly loadEntries: (archived: boolean) => Promise<CatalogEntry[]>,
    private readonly select: (entry: CatalogEntry, archive: boolean) => Promise<void>,
  ) {
    super(leaf);
  }
  getViewType() {
    return CLOUD_VIEW;
  }
  getDisplayText() {
    return 'Geode Drive files';
  }
  override getIcon() {
    return 'cloud';
  }
  protected override onOpen() {
    return this.show(false);
  }
  async show(archived: boolean) {
    this.archived = archived;
    const pane = this.contentEl;
    pane.empty();
    pane.createEl('h3', { text: archived ? 'Archived files' : 'Drive files' });
    const controls = pane.createDiv();
    controls.createEl('button', { text: 'Refresh' }).onclick = () => void this.show(archived);
    controls.createEl('button', { text: archived ? 'Current files' : 'Archived files' }).onclick =
      () => void this.show(!archived);
    const search = pane.createEl('input', { type: 'search', placeholder: 'Search by path' });
    const rows = pane.createDiv({ text: 'Loading files…' });
    try {
      const entries = await this.loadEntries(archived);
      const byPath = new Map<string, CatalogEntry>(entries.map((e) => [e.file.path, e]));
      const render = () => {
        rows.empty();
        const match = search.value.toLowerCase();
        const paths = entries
          .filter((e) => e.file.path.toLowerCase().includes(match))
          .map((e) => ({ path: e.file.path, size: e.file.size }));
        if (!paths.length) {
          rows.setText('No matching files');
          return;
        }
        const draw = (parent: HTMLElement, node: TreeNode) => {
          if (node.children.length) {
            const folder = parent.createEl('details');
            folder.createEl('summary', { text: node.name + ' · ' + formatBytes(node.bytes) });
            if (match) folder.open = true;
            const children = folder.createDiv();
            children.style.paddingInlineStart = '1em';
            const expand = () => {
              if (folder.open && !children.childElementCount)
                for (const child of node.children) draw(children, child);
            };
            folder.ontoggle = expand;
            expand();
            return;
          }
          const entry = byPath.get(node.path);
          if (!entry) return;
          new Setting(parent)
            .setName(node.name)
            .setDesc(formatBytes(node.bytes) + (entry.local ? ' · on device' : ' · cloud only'))
            .addButton((b) =>
              b
                .setButtonText(archived ? 'Restore' : entry.local ? 'Free space' : 'Download')
                .onClick(async () => {
                  b.setDisabled(true);
                  try {
                    await this.select(entry, archived);
                  } finally {
                    await this.show(this.archived);
                  }
                }),
            );
        };
        for (const node of buildPathTree(paths)) draw(rows, node);
      };
      search.oninput = render;
      render();
    } catch (error) {
      rows.setText(String(error));
    }
  }
}
