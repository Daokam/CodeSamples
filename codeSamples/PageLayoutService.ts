import { LexicalEditor } from "lexical";
import { MeasurementCache } from "./MeasurementCache";
import { HeightMeasurementService } from "./HeightMeasurementService";
import { PageRegistry } from "./PageRegistry";
import { OverflowDetector } from "./OverflowDetector";
import { PageRebalancer } from "./PageRebalancer";
import { CursorTracker } from "./CursorTracker";
import { RebalanceOperation } from "./types";
import {
  HeightConstants,
  TextConstants,
} from "@/redux/providers/ResponsiveEditorProvider";

// Default configuration values
const DEFAULT_CACHE_SIZE = 2000;
const PULL_END_OFFSET = -1; // Special offset value to indicate "end of node"

/**
 * PageLayoutService - Main orchestrator for pagination system
 *
 * Coordinates all pagination services to provide a complete pagination solution.
 * Prevents race conditions through scheduling and provides a clean API for the plugin.
 */
export class PageLayoutService {
  private measurementCache: MeasurementCache;
  private measurementService: HeightMeasurementService;
  private pageRegistry: PageRegistry;
  private overflowDetector: OverflowDetector;
  private pageRebalancer: PageRebalancer;
  private cursorTracker: CursorTracker;

  // Scheduling to prevent race conditions
  private isProcessing = false;
  private pendingUpdate = false;

  constructor(
    private editor: LexicalEditor,
    private availableHeight: number,
    private heightConstants: HeightConstants,
    private textConstants: TextConstants,
    cacheSize = DEFAULT_CACHE_SIZE,
    enableCanvasMeasurement = true
  ) {
    // Initialize all services
    this.measurementCache = new MeasurementCache(cacheSize);
    this.measurementService = new HeightMeasurementService(
      editor,
      this.measurementCache,
      heightConstants,
      textConstants,
      enableCanvasMeasurement
    );
    this.pageRegistry = new PageRegistry();
    this.overflowDetector = new OverflowDetector(
      this.measurementService,
      this.pageRegistry,
      availableHeight
    );
    this.pageRebalancer = new PageRebalancer(
      editor,
      this.measurementCache,
      this.pageRegistry,
      this.overflowDetector
    );
    this.cursorTracker = new CursorTracker(editor, this.pageRegistry);
  }

  /**
   * Check and rebalance all pages
   * This is the main entry point for pagination updates
   */
  async checkAndRebalance(): Promise<RebalanceOperation[]> {
    // If already processing, mark pending and return
    if (this.isProcessing) {
      this.pendingUpdate = true;
      return [];
    }

    this.isProcessing = true;

    try {
      let operations: RebalanceOperation[] = [];

      // Run all operations within editor.update() context
      this.editor.update(
        () => {
          // Save cursor position before rebalancing
          this.cursorTracker.saveCursorPosition();

          // Detect and fix all overflows (push nodes down)
          operations = this.pageRebalancer.rebalanceAll();

          // Pull nodes back from next pages when space available
          const totalPages = this.pageRegistry.getPageCount();
          for (let i = 0; i < totalPages - 1; i++) {
            const availableSpace = this.calculateAvailableHeight(i);
            if (availableSpace > 0) {
              const pullOp = this.pageRebalancer.pullNodesFromNextPage(
                i,
                availableSpace
              );
              if (pullOp) {
                operations.push(pullOp);
              }
            }
          }

          // Clean up empty pages
          const cleanupOps = this.pageRebalancer.removeEmptyPages();
          operations.push(...cleanupOps);

          // Update page numbers to be sequential
          this.pageRegistry.updatePageNumbers();

          // Restore cursor position if needed
          if (operations.length > 0) {
            this.restoreCursorAfterRebalance(operations);
          }
        },
        { tag: "history-merge" }
      );

      return operations;
    } finally {
      this.isProcessing = false;
      this.pendingUpdate = false;
    }
  }

  /**
   * Check and rebalance starting from a specific page
   * More efficient for localized changes
   */
  async checkAndRebalanceFromPage(
    pageIndex: number
  ): Promise<RebalanceOperation[]> {
    if (this.isProcessing) {
      this.pendingUpdate = true;
      return [];
    }

    this.isProcessing = true;

    try {
      let operations: RebalanceOperation[] = [];

      this.editor.update(
        () => {
          this.cursorTracker.saveCursorPosition();

          operations = this.pageRebalancer.rebalanceFromPage(pageIndex);

          const cleanupOps = this.pageRebalancer.removeEmptyPages();
          operations.push(...cleanupOps);

          this.pageRegistry.updatePageNumbers();

          // Restore cursor position if needed
          if (operations.length > 0) {
            this.restoreCursorAfterRebalance(operations);
          }
        },
        { tag: "history-merge" }
      );

      return operations;
    } finally {
      this.isProcessing = false;
      this.pendingUpdate = false;
    }
  }

  /**
   * Restore cursor position after rebalancing operations
   * Handles both standard moves and pull-backward operations
   */
  private restoreCursorAfterRebalance(operations: RebalanceOperation[]): void {
    const savedPos = this.cursorTracker.getSavedPosition();
    if (!savedPos?.shouldFollow) return;

    // Check for pull-backward operations where cursor was on source page
    const pullBackOps = operations.filter(
      (op) =>
        op.type === "pull-backward" && op.sourcePageIndex === savedPos.pageIndex
    );

    if (pullBackOps.length > 0) {
      // Cursor was on a page that had content pulled from it
      // Move cursor to end of last pulled node on target page
      for (const op of pullBackOps) {
        if (op.nodes.length > 0) {
          const lastPulledNode = op.nodes[op.nodes.length - 1];
          this.cursorTracker.restoreCursorInMovedNodes(
            [lastPulledNode],
            lastPulledNode.getKey(),
            PULL_END_OFFSET
          );
          break;
        }
      }
    } else {
      // Standard case: cursor node was moved
      const relevantOps = operations.filter(
        (op) =>
          (savedPos.parentKey && op.nodeKeys.includes(savedPos.parentKey)) ||
          op.nodeKeys.includes(savedPos.nodeKey)
      );

      for (const op of relevantOps) {
        if (
          this.cursorTracker.restoreCursorInMovedNodes(
            op.nodes,
            savedPos.nodeKey,
            savedPos.offset
          )
        ) {
          break;
        }
      }
    }
  }

  /**
   * Calculate available height on a specific page
   * Returns positive value if space available, 0 if full, negative if overflow
   */
  private calculateAvailableHeight(pageIndex: number): number {
    const page = this.pageRegistry.getPage(pageIndex);
    if (!page) return 0;

    const children = page.getChildren();
    if (children.length === 0) {
      return this.availableHeight; // Entire page is available
    }

    // Calculate total height of all children
    let totalHeight = 0;
    for (const child of children) {
      const height = this.measurementService.measureSingle(child);
      totalHeight += height;
    }

    return this.availableHeight - totalHeight;
  }

  /**
   * Invalidate cache for all nodes
   * Call this when content changes
   */
  invalidateNodes(): void {
    this.measurementCache.clear();
  }

  /**
   * Clear the entire measurement cache
   * Useful for major changes or debugging
   */
  clearCache(): void {
    this.measurementCache.clear();
  }

  /**
   * Update available height (e.g., window resize)
   */
  setAvailableHeight(height: number): void {
    this.availableHeight = height;
    this.overflowDetector.setAvailableHeight(height);
  }

  /**
   * Get available height
   */
  getAvailableHeight(): number {
    return this.availableHeight;
  }

  /**
   * Update height and text constants without recreating service
   * Useful when responsive settings change
   */
  updateConstants(
    heightConstants: HeightConstants,
    textConstants: TextConstants
  ): void {
    this.heightConstants = heightConstants;
    this.textConstants = textConstants;
    this.measurementService.updateConstants(heightConstants, textConstants);
  }

  /**
   * Get service statistics for testing purposes
   */
  getStats(): {
    cache: {
      size: number;
      hits: number;
      misses: number;
      hitRate: number;
    };
    pages: {
      totalPages: number;
      totalNodes: number;
      avgNodesPerPage: number;
      minNodesPerPage: number;
      maxNodesPerPage: number;
    };
    overflow: {
      totalPages: number;
      pagesWithOverflow: number;
      totalExcessHeight: number;
      avgExcessPerOverflowPage: number;
    };
    cursor: {
      hasSavedPosition: boolean;
      savedPageIndex: number | null;
      currentPageIndex: number | null;
    };
    processing: {
      isProcessing: boolean;
      hasPendingUpdate: boolean;
    };
  } {
    let overflowStats = {
      totalPages: 0,
      pagesWithOverflow: 0,
      totalExcessHeight: 0,
      avgExcessPerOverflowPage: 0,
    };

    let cursorStats = {
      hasSavedPosition: false,
      savedPageIndex: null as number | null,
      currentPageIndex: null as number | null,
    };

    // Read operations that need editor state
    try {
      this.editor.getEditorState().read(() => {
        overflowStats = this.overflowDetector.getOverflowStats();
      });
    } catch {
      // If no editor state available, return defaults
    }

    return {
      cache: this.measurementCache.getStats(),
      pages: this.pageRegistry.getStatistics(),
      overflow: overflowStats,
      cursor: cursorStats,
      processing: {
        isProcessing: this.isProcessing,
        hasPendingUpdate: this.pendingUpdate,
      },
    };
  }

  isCurrentlyProcessing(): boolean {
    return this.isProcessing;
  }

  hasPendingUpdate(): boolean {
    return this.pendingUpdate;
  }

  getServices() {
    return {
      cache: this.measurementCache,
      measurement: this.measurementService,
      registry: this.pageRegistry,
      overflow: this.overflowDetector,
      rebalancer: this.pageRebalancer,
      cursor: this.cursorTracker,
    };
  }

  dispose(): void {
    this.measurementService.dispose();
    this.measurementCache.clear();
    this.cursorTracker.clearSavedPosition();
  }

  reset(): void {
    this.measurementCache.clear();
    this.measurementCache.resetStats();
    this.cursorTracker.clearSavedPosition();
    this.isProcessing = false;
    this.pendingUpdate = false;
  }

  /**
   * Validate the current page structure
   * Returns validation errors if any
   */
  validate(): { valid: boolean; errors: string[] } {
    let result = { valid: true, errors: [] as string[] };

    try {
      this.editor.getEditorState().read(() => {
        result = this.pageRebalancer.validatePageStructure();
      });
    } catch {
      result = {
        valid: false,
        errors: ["Cannot validate: no active editor state"],
      };
    }

    return result;
  }
}
