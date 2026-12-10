import { Component, type ReactNode } from "react";

/** A render throw in a tile body must not white-screen the whole stage (a bad
 * snapshot is cached and re-served every boot) — each body is wrapped so a
 * single sick tile fails alone. Moved out of the Atlas dashboard WidgetFrame
 * during the Meridian extraction; the widget chrome (WidgetFrame/ageText) and
 * its shared SourceState type stayed in Atlas. */
export class ErrorBoundary extends Component<{ children: ReactNode; fallback?: ReactNode }, { failed: boolean }> {
  constructor(props: { children: ReactNode; fallback?: ReactNode }) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return this.props.fallback ?? <div className="widget-empty">⚠ widget error</div>;
    }
    return this.props.children;
  }
}
