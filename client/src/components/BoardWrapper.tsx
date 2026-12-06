import React, { useRef, useEffect, useLayoutEffect, useState } from 'react';
import { ZoomIn, ZoomOut } from 'lucide-react';

interface BoardWrapperProps {
  children: React.ReactNode;
  /** Logical dimensions of the board being scaled. */
  virtualWidth?: number;
  virtualHeight?: number;
  /** Breathing room between the board and the available viewport. */
  padding?: number;
}

export const BoardWrapper: React.FC<BoardWrapperProps> = ({
  children,
  virtualWidth = 1000,
  virtualHeight = 1000,
  padding = 12,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 1, height: 1, scale: 1, fit: 1 });
  // Boards always open fitted to the screen. On small screens players can
  // zoom in to read tile text and pan around, then snap back to the full view.
  const [zoomed, setZoomed] = useState(false);
  const [isCompact, setIsCompact] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 900px)').matches);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const resizeBoard = () => {
      const wAvail = Math.max(1, container.clientWidth - padding * 2);
      const hAvail = Math.max(1, container.clientHeight - padding * 2);
      const fit = Math.min(1, Math.max(0.08, Math.min(wAvail / virtualWidth, hAvail / virtualHeight)));
      const compact = window.matchMedia('(max-width: 900px)').matches;
      setIsCompact(compact);
      const zoomScale = Math.min(1, Math.max(fit * 1.9, 0.7));
      setViewport({
        width: container.clientWidth,
        height: container.clientHeight,
        scale: compact && zoomed ? zoomScale : fit,
        fit,
      });
    };

    resizeBoard();
    const observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(resizeBoard)
      : null;
    observer?.observe(container);
    window.addEventListener('resize', resizeBoard);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resizeBoard);
    };
  }, [padding, virtualHeight, virtualWidth, zoomed]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    container.scrollTo({
      left: Math.max(0, (container.scrollWidth - container.clientWidth) / 2),
      top: Math.max(0, (container.scrollHeight - container.clientHeight) / 2),
    });
  }, [viewport]);

  const renderedWidth = virtualWidth * viewport.scale;
  const renderedHeight = virtualHeight * viewport.scale;
  const panWidth = Math.max(viewport.width, renderedWidth + padding * 2);
  const panHeight = Math.max(viewport.height, renderedHeight + padding * 2);

  const canZoom = isCompact && viewport.fit < 0.62;

  return (
    <div className="board-stage-frame">
    <div
      ref={containerRef}
      className={`board-stage${zoomed ? ' is-zoomed' : ''}`}
      tabIndex={0}
      aria-label={zoomed ? 'Game board, zoomed in. Scroll in any direction to explore.' : 'Game board'}
    >
      <div
        className="board-stage__pan"
        style={{
          width: `${panWidth}px`,
          height: `${panHeight}px`,
        }}
      >
        <div
          className="board-stage__canvas"
          style={{
            width: `${virtualWidth}px`,
            height: `${virtualHeight}px`,
            left: `${(panWidth - renderedWidth) / 2}px`,
            top: `${(panHeight - renderedHeight) / 2}px`,
            transform: `scale(${viewport.scale})`,
            transformOrigin: 'top left',
          }}
        >
          {children}
        </div>
      </div>
    </div>
    {canZoom && (
      <button
        type="button"
        className="board-zoom-toggle"
        onClick={() => setZoomed(z => !z)}
        aria-pressed={zoomed}
        aria-label={zoomed ? 'Fit board to screen' : 'Zoom in on board'}
      >
        {zoomed ? <ZoomOut size={18} /> : <ZoomIn size={18} />}
      </button>
    )}
    </div>
  );
};
