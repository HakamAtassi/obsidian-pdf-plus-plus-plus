import { Component } from 'obsidian';
import { flashOpacity } from 'utils/flash';

import { PDFPlusLibSubmodule } from 'lib/submodule';
import { getTextLayerInfo } from 'utils';
import { PDFPageView, PDFViewerChild, Rect, TextContentItem } from 'typings';


/** Adding text highlight in PDF viewers without writing into files */
export class ViewerHighlightLib extends PDFPlusLibSubmodule {
    getPDFPlusBacklinkHighlightLayer(pageView: PDFPageView): HTMLElement {
        const pageDiv = pageView.div;
        return pageDiv.querySelector<HTMLElement>('div.pdf-plus-backlink-highlight-layer')
            ?? pageDiv.createDiv('pdf-plus-backlink-highlight-layer', (layerEl) => {
                window.pdfjsLib.setLayerDimensions(layerEl, pageView.viewport);
            });
    }

    placeRectInPage(rect: Rect, page: PDFPageView) {
        const viewBox = page.pdfPage.view;
        const pageX = viewBox[0];
        const pageY = viewBox[1];
        const pageWidth = viewBox[2] - viewBox[0];
        const pageHeight = viewBox[3] - viewBox[1];

        const mirroredRect = window.pdfjsLib.Util.normalizeRect([rect[0], viewBox[3] - rect[1] + viewBox[1], rect[2], viewBox[3] - rect[3] + viewBox[1]]) as [number, number, number, number];
        const layerEl = this.getPDFPlusBacklinkHighlightLayer(page);
        const rectEl = layerEl.createDiv('pdf-plus-backlink');
        rectEl.setCssStyles({
            left: `${100 * (mirroredRect[0] - pageX) / pageWidth}%`,
            top: `${100 * (mirroredRect[1] - pageY) / pageHeight}%`,
            width: `${100 * (mirroredRect[2] - mirroredRect[0]) / pageWidth}%`,
            height: `${100 * (mirroredRect[3] - mirroredRect[1]) / pageHeight}%`,
        });

        return rectEl;
    }

    /**
     * Returns true if the given text selection is already entirely visible in the (non-embed) PDF viewer,
     * in which case opening a link to it should not move the scroll position at all.
     * 
     * @param range [[beginIndex, beginOffset], [endIndex, endOffset]]
     */
    isTextRangeInView(child: PDFViewerChild, page: number, range: [[number, number], [number, number]]): boolean {
        const pdfViewer = child.pdfViewer;
        if (!pdfViewer || pdfViewer.isEmbed) return false;
        const containerEl = pdfViewer.dom?.viewerContainerEl;
        if (!containerEl) return false;
        if (!(1 <= page && page <= pdfViewer.pagesCount)) return false;

        const pageView = child.getPage(page);
        if (!pageView?.div.dataset.loaded || !pageView.textLayer) return false;
        const textDivs = getTextLayerInfo(pageView.textLayer)?.textDivs;
        const firstEl = textDivs?.[range[0][0]];
        const lastEl = textDivs?.[range[1][0]];
        if (!firstEl || !lastEl || !firstEl.instanceOf?.(HTMLElement) || !lastEl.instanceOf?.(HTMLElement)) return false;
        if (!firstEl.isConnected || !lastEl.isConnected) return false;

        const container = containerEl.getBoundingClientRect();
        const first = firstEl.getBoundingClientRect();
        const last = lastEl.getBoundingClientRect();
        // The viewer is hidden (e.g. in a background tab) or the text layer is not laid out yet
        if (!container.height || !first.height || !last.height) return false;

        return Math.min(first.top, last.top) >= container.top
            && Math.max(first.bottom, last.bottom) <= container.bottom
            && Math.min(first.left, last.left) >= container.left
            && Math.max(first.right, last.right) <= container.right;
    }

    /** The flash that is currently running in each viewer. */
    private flashes = new WeakMap<PDFViewerChild, { el: HTMLElement, animation: Animation }>();
    /** The target that has been flashed since the last navigation in each viewer. */
    private flashedKeys = new WeakMap<PDFViewerChild, string>();

    /** To be called when a link is opened in the viewer, so that its target is flashed (again). */
    resetFlash(child: PDFViewerChild) {
        this.flashedKeys.delete(child);
    }

    /**
     * Make the text selection that has just been opened via a link pulse once (see utils/flash.ts).
     * Obsidian's own temporary highlight (a yellow background) is very hard to spot, especially on top
     * of a backlink highlight of the same color. The pulsing rectangles have the same shape as the
     * backlink highlight, so it looks as if the highlight itself lights up.
     * 
     * The flash owns its whole life cycle: it removes itself when the animation ends, so no timer
     * elsewhere has to clear it. A new flash simply replaces the one that is still running.
     * 
     * @param range [[beginIndex, beginOffset], [endIndex, endOffset]]
     */
    flashTextRange(child: PDFViewerChild, pageView: PDFPageView, textLayerInfo: { textDivs: HTMLElement[], textContentItems: TextContentItem[] }, range: [[number, number], [number, number]]) {
        // Obsidian highlights the target again every time the page is re-rendered (e.g. after zooming).
        // Flash once per navigation only.
        const key = `${pageView.id}:${range.flat().join(',')}`;
        if (this.flashedKeys.get(child) === key) return;
        this.flashedKeys.set(child, key);

        const current = this.flashes.get(child);
        if (current) {
            current.animation.cancel();
            current.el.remove();
            this.flashes.delete(child);
        }

        const [[beginIndex, beginOffset], [endIndex, endOffset]] = range;
        let rects: Rect[];
        try {
            rects = this.lib.highlight.geometry
                .computeMergedHighlightRects(textLayerInfo, beginIndex, beginOffset, endIndex, endOffset)
                .map(({ rect }) => rect);
        } catch (err) {
            console.error(err);
            return;
        }
        if (!rects.length) return;

        const pageDiv = pageView.div;
        const layerEl = pageDiv.querySelector<HTMLElement>(':scope > .pdf-plus-focus-layer')
            ?? pageDiv.createDiv('pdf-plus-focus-layer');

        // The opacity is animated on the group as a whole so that overlapping rectangles don't look darker
        const el = layerEl.createDiv('pdf-plus-focus-flash-group');
        for (const rect of rects) {
            const rectEl = this.placeRectInPage(rect, pageView);
            rectEl.className = 'pdf-plus-focus-flash';
            el.appendChild(rectEl);
        }

        // Invisible before and after (see styles.css), so nothing lingers once the pulse is over
        const animation = flashOpacity(el);
        animation.onfinish = () => {
            el.remove();
            if (this.flashes.get(child)?.el === el) this.flashes.delete(child);
        };
        this.flashes.set(child, { el, animation });
    }

    /**
     * Render highlighting DOM elements for `subpathHighlight` of the given `child`.
     * `subpathHighlight` must be set by `child.applySubpath` before calling this method.
     * 
     * @param child 
     * @param duration The duration in seconds to highlight the subpath. If it's 0, the highlight will not be removed until the user clicks on the page.
     */
    highlightSubpath(child: PDFViewerChild, duration: number) {
        if (child.subpathHighlight?.type === 'text') {
            const component = new Component();
            component.load();

            this.lib.onTextLayerReady(child.pdfViewer, component, (pageNumber) => {
                if (child.subpathHighlight?.type !== 'text') return;
                const { page, range } = child.subpathHighlight;
                if (page !== pageNumber) return;

                child.highlightText(page, range);
                if (duration > 0) {
                    setTimeout(() => {
                        child.clearTextHighlight();
                    }, duration * 1000);
                }

                component.unload();
            });
        } else if (child.subpathHighlight?.type === 'annotation') {
            const component = new Component();
            component.load();

            this.lib.onAnnotationLayerReady(child.pdfViewer, component, (pageNumber) => {
                if (child.subpathHighlight?.type !== 'annotation') return;
                const { page, id } = child.subpathHighlight;
                if (page !== pageNumber) return;

                child.highlightAnnotation(page, id);
                if (duration > 0) setTimeout(() => child.clearAnnotationHighlight(), duration * 1000);

                component.unload();
            });
        } else if (child.subpathHighlight?.type === 'rect') {
            const component = new Component();
            component.load();

            this.lib.onPageReady(child.pdfViewer, component, (pageNumber) => {
                if (child.subpathHighlight?.type !== 'rect') return;

                const { page, rect } = child.subpathHighlight;
                if (page !== pageNumber) return;

                this.highlightRect(child, page, rect);
                if (duration > 0) {
                    setTimeout(() => {
                        this.clearRectHighlight(child);
                    }, duration * 1000);
                }

                component.unload();
            });
        }
    }

    /** 
     * The counterpart of `PDFViewerChild.prototype.highlightText` and `PDFViewerChild.prototype.highlightAnnotation`
     * for rectangular selections.
     */
    highlightRect(child: PDFViewerChild, page: number, rect: Rect) {
        this.clearRectHighlight(child);

        if (1 <= page && page <= child.pdfViewer.pagesCount) {
            const pageView = child.getPage(page);
            if (pageView?.div.dataset.loaded) {
                child.rectHighlight = this.placeRectInPage(rect, pageView);
                child.rectHighlight.addClass('rect-highlight');

                // If `zoomToFitRect === true`, it will be handled by `PDFViewerChild.prototype.applySubpath` as a FitR destination.
                if (!this.settings.zoomToFitRect) {
                    activeWindow.setTimeout(() => {
                        window.pdfjsViewer.scrollIntoView(child.rectHighlight, {
                            top: - this.settings.embedMargin
                        });
                    });    
                }
            }
        }
    }

    /** 
     * The counterpart of `PDFViewerChild.prototype.clearTextHighlight` and `PDFViewerChild.prototype.clearAnnotationHighlight`
     * for rectangular selections.
     */
    clearRectHighlight(child: PDFViewerChild) {
        if (child.rectHighlight) {
            child.rectHighlight.detach();
            child.rectHighlight = null;
        }
    }
}
