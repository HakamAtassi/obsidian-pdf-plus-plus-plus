import { MarkdownView, Notice, TFile, WorkspaceLeaf, WorkspaceTabs, getLinkpath, normalizePath, parseLinktext } from 'obsidian';

import { PDFPlusLibSubmodule } from './submodule';
import { TemplateProcessor } from 'template';


/**
 * An "annotation note" is the markdown file that collects the highlights (links to text selections) of a PDF file.
 * Each PDF file has at most one annotation note.
 */
export class AnnotationNoteLib extends PDFPlusLibSubmodule {
    /** The vault path where the annotation note for the given PDF file will be created if it does not exist yet. */
    getDefaultPath(pdf: TFile): string {
        let name = pdf.basename;
        const format = this.settings.annotationNoteNameFormat;
        if (format) {
            try {
                const processor = new TemplateProcessor(this.plugin, { file: pdf, folder: pdf.parent, app: this.app });
                name = `${processor.evalTemplate(format)}`;
            } catch (err) {
                console.error(err);
                new Notice(`${this.plugin.manifest.name}: The annotation note name format is invalid. The PDF file name is used instead.`);
            }
        }
        // Remove characters that cannot be used in file names or links, and leading dots (a file whose name
        // starts with a dot is hidden) and trailing dots (not allowed on Windows)
        name = name.replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '') || pdf.basename;

        const folder = this.settings.annotationNoteFolder.trim();
        return normalizePath((folder ? folder + '/' : '') + name + '.md');
    }

    /**
     * Find the existing annotation note for the given PDF file. The following are tried in this order:
     * 
     * 1. A note with a property (the name is specified by the `proxyMDProperty` setting) linking to the PDF file.
     * 2. The note at the default path (see `getDefaultPath`).
     * 3. A note in the annotation note folder that already contains highlights of the PDF file.
     *    If there are multiple, the one with the most highlights is chosen.
     */
    find(pdf: TFile): TFile | null {
        // A note that has just been created is not in the metadata cache yet, so the lookups below can miss it
        const created = this.createdNotes.get(pdf);
        if (created && this.app.vault.getAbstractFileByPath(created.path) === created) return created;

        const backlinks = this.app.metadataCache.getBacklinksForFile(pdf);
        const sourcePaths = backlinks.keys().sort();

        const property = this.settings.proxyMDProperty;
        if (property) {
            for (const sourcePath of sourcePaths) {
                const cache = this.app.metadataCache.getCache(sourcePath);
                const isLinked = cache?.frontmatterLinks?.some((link) => {
                    if (link.key !== property && !link.key.startsWith(property + '.')) return false;
                    return this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link.link), sourcePath) === pdf;
                });
                if (isLinked) {
                    const file = this.app.vault.getAbstractFileByPath(sourcePath);
                    if (file instanceof TFile && file.extension === 'md') return file;
                }
            }
        }

        // Two PDF files with the same name (in different folders) have the same default path:
        // the note there might be the annotation note of the other one.
        const defaultFile = this.app.vault.getAbstractFileByPath(this.getDefaultPath(pdf));
        if (defaultFile instanceof TFile && !this.isLinkedToAnotherPDF(defaultFile, pdf)) return defaultFile;

        const folder = normalizePath(this.settings.annotationNoteFolder.trim());
        const folderPrefix = folder === '/' ? '' : folder + '/';
        // Without a dedicated folder, any note in the vault that quotes the PDF would qualify. Don't guess then.
        if (!folderPrefix) return null;

        let best: TFile | null = null;
        let bestCount = 0;
        for (const sourcePath of sourcePaths) {
            if (!sourcePath.startsWith(folderPrefix)) continue;
            const count = (backlinks.get(sourcePath) ?? [])
                .filter((ref) => /[#&](selection|annotation|rect)=/.test(parseLinktext(ref.link).subpath))
                .length;
            if (count > bestCount) {
                const file = this.app.vault.getAbstractFileByPath(sourcePath);
                if (file instanceof TFile && file.extension === 'md') {
                    best = file;
                    bestCount = count;
                }
            }
        }

        return best;
    }

    /** Whether the note is linked, via the property, to PDF file(s) other than the given one only. */
    private isLinkedToAnotherPDF(note: TFile, pdf: TFile): boolean {
        const property = this.settings.proxyMDProperty;
        if (!property) return false;
        const targets = (this.app.metadataCache.getFileCache(note)?.frontmatterLinks ?? [])
            .filter((link) => link.key === property || link.key.startsWith(property + '.'))
            .map((link) => this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link.link), note.path))
            .filter((file): file is TFile => !!file && file.extension === 'pdf');
        return targets.length > 0 && !targets.includes(pdf);
    }

    /** The notes created in this session, by PDF file. */
    private createdNotes = new WeakMap<TFile, TFile>();

    /** The notes that are being created right now, by the path of the PDF file. */
    private pendingCreations = new Map<string, Promise<TFile>>();

    async findOrCreate(pdf: TFile): Promise<TFile> {
        const found = this.find(pdf);
        if (found) return found;

        // Two requests in quick succession (e.g. two highlights) must not create two notes
        let pending = this.pendingCreations.get(pdf.path);
        if (!pending) {
            pending = this.create(pdf).finally(() => this.pendingCreations.delete(pdf.path));
            this.pendingCreations.set(pdf.path, pending);
        }
        return pending;
    }

    async create(pdf: TFile): Promise<TFile> {
        // The default path can be taken: by the annotation note of another PDF with the same name, or by a file
        // that only differs in case on a case-insensitive file system. `getAvailablePath` appends a number then.
        let path = this.getDefaultPath(pdf);
        if (await this.app.vault.adapter.exists(path)) {
            path = this.app.vault.getAvailablePath(path.slice(0, -'.md'.length), 'md');
        }

        const folderPath = path.contains('/') ? path.slice(0, path.lastIndexOf('/')) : '';
        if (folderPath && !this.app.vault.getAbstractFileByPath(folderPath)) {
            try {
                await this.app.vault.createFolder(folderPath);
            } catch (err) {
                // On a case-insensitive file system, the folder can exist under a name that differs in case only
                if (!await this.app.vault.adapter.exists(folderPath)) throw err;
            }
        }

        // Link the note to the PDF file via a property so that it can be found even after being renamed or moved.
        // JSON.stringify produces a valid double-quoted YAML string whatever characters the file name contains.
        let data = '';
        const property = this.settings.proxyMDProperty;
        if (property) {
            const link = `[[${pdf.path}|${pdf.basename.replace(/[[\]|]/g, ' ')}]]`;
            data = `---\n${property}: ${JSON.stringify(link)}\n---\n\n`;
        }

        const note = await this.app.vault.create(path, data);
        this.createdNotes.set(pdf, note);
        return note;
    }

    /** Open the annotation note for the given PDF file, creating it first if necessary. */
    async open(pdf: TFile) {
        const existing = this.find(pdf);
        const file = existing ?? await this.findOrCreate(pdf);
        if (!existing) {
            new Notice(`${this.plugin.manifest.name}: Created "${file.path}"`);
        }

        // Make the following highlights go to this note
        this.plugin.lastPasteFile = file;

        // Use the tab group next to the PDF if the PDF is open, and a tab of the main area otherwise.
        // A copy of the note in a sidebar is ignored, so that this never reveals or fills a sidebar.
        const mainAreaLeaf = () => this.app.workspace.getLeavesOfType('markdown').find((other) => {
            return this.lib.workspace.isInMainArea(other) && this.lib.workspace.getFilePathInLeaf(other, 'markdown') === file.path;
        }) ?? null;
        const isExistingLeaf = !!mainAreaLeaf();

        const pdfLeaf = this.getPDFLeaf(pdf);
        let leaf = (pdfLeaf ? await this.showBeside(pdfLeaf) : null) ?? mainAreaLeaf();
        if (!leaf) {
            leaf = this.app.workspace.getLeaf('tab');
            await leaf.openFile(file);
        }
        if (!leaf) return;

        await this.lib.workspace.revealLeaf(leaf);
        this.app.workspace.setActiveLeaf(leaf, { focus: true });
        if (!isExistingLeaf && leaf.view instanceof MarkdownView) {
            leaf.view.editor.exec('goEnd');
        }
    }

    private queue: Promise<unknown> = Promise.resolve();
    /** The PDF file that `onPDFActivated` has last shown the annotation note for. */
    private lastActivatedPDFPath: string | null = null;

    /**
     * To be called when a leaf becomes active or a file is opened in it. Shows the annotation note next to the
     * PDF, but only when the user has moved on to *another* PDF: coming back to the same PDF (which also
     * happens right after closing a tab next to it) must not reopen a note that the user has closed.
     */
    onPDFActivated(leaf: WorkspaceLeaf | null) {
        if (!leaf || !this.lib.isPDFView(leaf.view) || !leaf.view.file || !this.lib.workspace.isInMainArea(leaf)) return;

        const path = leaf.view.file.path;
        if (path === this.lastActivatedPDFPath) return;
        this.lastActivatedPDFPath = path;

        this.showBeside(leaf).catch((err) => console.error(err));
    }

    /**
     * Show the annotation note of the PDF opened in the given leaf in the tab group next to it,
     * without moving the focus away from the PDF. Nothing happens if the PDF has no annotation note yet.
     * 
     * Existing tabs are never replaced, moved or closed: the note's tab is brought to the front if it is
     * already open, and otherwise the note gets a new tab.
     */
    showBeside(pdfLeaf: WorkspaceLeaf): Promise<WorkspaceLeaf | null> {
        // One at a time: `active-leaf-change` can fire several times in a row, and two runs in parallel
        // would each open their own tab.
        const result = this.queue.then(() => this.doShowBeside(pdfLeaf));
        this.queue = result.catch((err) => console.error(err));
        return result;
    }

    private async doShowBeside(pdfLeaf: WorkspaceLeaf): Promise<WorkspaceLeaf | null> {
        if (!this.lib.isPDFView(pdfLeaf.view) || !pdfLeaf.view.file) return null;

        const note = this.find(pdfLeaf.view.file);
        if (!note) return null;
        const leaf = this.getLeafBeside(pdfLeaf, note);
        if (!leaf) return null;

        if (this.lib.workspace.getFilePathInLeaf(leaf, 'markdown') !== note.path) {
            await leaf.openFile(note, { active: false });
        }
        // A tab that has not been loaded since Obsidian started is loaded here and awaited. Selecting the tab
        // would also load it, but without anyone waiting for it, and a highlight pasted into the note
        // in the meantime would be overwritten when the load finishes.
        await this.lib.workspace.ensureViewLoaded(leaf);
        if (leaf.parent instanceof WorkspaceTabs && leaf.parent !== pdfLeaf.parent) {
            leaf.parent.selectTab(leaf);
        }
        return leaf;
    }

    /**
     * The one place that decides where a note opened from a PDF goes: PDFs on the left, notes on the right.
     * Returns the tab to show the given note in (an empty one unless the note is already open), or null if
     * the PDF is not in a regular tab of the main area. Sidebars are never used, and existing tabs are never
     * replaced.
     * 
     * 1. The tab that already shows the note, anywhere in the main area of the PDF's window.
     * 2. Otherwise a tab in the tab group right of the PDF's one, or left of it if the PDF is in the
     *    rightmost one: an empty tab ("New tab") if there is one, a new tab if not.
     * 3. Only if the PDF's tab group is the only one, a tab in a new tab group on its right.
     */
    getLeafBeside(pdfLeaf: WorkspaceLeaf, note: TFile): WorkspaceLeaf | null {
        const { workspace } = this.app;
        const pdfTabs = pdfLeaf.parent;
        if (!(pdfTabs instanceof WorkspaceTabs) || !this.lib.workspace.isInMainArea(pdfLeaf)) return null;

        const existing = this.lib.workspace.getMainAreaLeaves(pdfLeaf)
            .find((other) => other !== pdfLeaf && this.lib.workspace.getFilePathInLeaf(other, 'markdown') === note.path);
        if (existing) return existing;

        // The new tab is created in the background: the PDF stays the active tab
        const noteTabs = this.lib.workspace.getNeighborTabGroup(pdfTabs, pdfLeaf);
        if (!noteTabs) return this.lib.workspace.createLeafInBackground(() => workspace.createLeafBySplit(pdfLeaf, 'vertical'));

        return (noteTabs.children as WorkspaceLeaf[]).find((other) => other.getViewState().type === 'empty')
            ?? this.lib.workspace.createLeafInBackground(() => workspace.createLeafInParent(noteTabs, noteTabs.children.length));
    }

    /** The leaf in the main area that the given PDF file is opened in, preferring the active one. */
    getPDFLeaf(pdf: TFile): WorkspaceLeaf | null {
        const leaves = this.app.workspace.getLeavesOfType('pdf')
            .filter((leaf) => this.lib.isPDFView(leaf.view) && leaf.view.file === pdf);
        return leaves.find((leaf) => leaf === this.app.workspace.getMostRecentLeaf()) ?? leaves[0] ?? null;
    }

    /** The PDF file that the "Open annotation note" command should work on. */
    getActivePDFFile(): TFile | null {
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile && activeFile.extension === 'pdf') return activeFile;
        return this.lib.getPDFViewerChild(true)?.file ?? null;
    }
}
