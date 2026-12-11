import "./ChatTextShimmer.css";

export function ChatTextShimmer({ text, active, className, title }: {
  text: string;
  active: boolean;
  className?: string;
  title?: string;
}) {
  return <span className={`chat-text-shimmer${className ? ` ${className}` : ""}`} title={title}>
    <span className="chat-text-shimmer-label">{text}</span>
    {active && <span aria-hidden="true" className="chat-text-shimmer-clip">
      <span className="chat-text-shimmer-sweep" data-highlight={text} />
    </span>}
  </span>;
}
