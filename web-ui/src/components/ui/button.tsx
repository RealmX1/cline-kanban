import { type ButtonHTMLAttributes, forwardRef, type ReactNode } from "react";

import { cn } from "@/components/ui/cn";

export type ButtonVariant =
	| "default"
	| "primary"
	| "danger"
	| "ghost"
	| "status-purple"
	| "status-gold"
	| "status-green"
	| "status-cyan";
export type ButtonSize = "xs" | "compact" | "sm" | "md";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	variant?: ButtonVariant;
	size?: ButtonSize;
	icon?: ReactNode;
	iconRight?: ReactNode;
	fill?: boolean;
}

const variantStyles: Record<ButtonVariant, string> = {
	"status-purple":
		"text-status-purple bg-status-purple/10 border border-status-purple/30 hover:bg-status-purple/20 active:bg-status-purple/30",
	"status-gold":
		"text-status-gold bg-status-gold/10 border border-status-gold/30 hover:bg-status-gold/20 active:bg-status-gold/30",
	"status-green":
		"text-status-green bg-status-green/10 border border-status-green/30 hover:bg-status-green/20 active:bg-status-green/30",
	"status-cyan":
		"text-status-cyan bg-status-cyan/10 border border-status-cyan/30 hover:bg-status-cyan/20 active:bg-status-cyan/30",
	default:
		"bg-surface-2 border border-border-bright text-text-primary hover:bg-surface-3 hover:border-border-bright active:bg-surface-4",
	primary: "bg-accent text-accent-fg border border-transparent hover:bg-accent-hover active:brightness-90",
	danger:
		"bg-status-red/10 text-status-red border border-status-red/30 hover:bg-status-red/20 active:bg-status-red/30",
	ghost: "bg-transparent text-text-secondary border border-transparent hover:text-text-primary hover:bg-surface-3 active:bg-surface-4",
};

const sizeStyles: Record<ButtonSize, string> = {
	xs: "h-5 px-1 text-[11px] gap-1",
	compact: "h-6 px-1.5 text-[11px] gap-1",
	sm: "h-7 px-2 text-xs gap-1.5",
	md: "h-8 px-3 text-[13px] gap-2",
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
	{ variant = "default", size = "md", icon, iconRight, fill, children, className, disabled, ...props },
	ref,
) {
	const iconOnly = !children && !!(icon || iconRight);
	const buttonType = props.type ?? "button";

	return (
		<button
			ref={ref}
			type={buttonType}
			className={cn(
				"inline-flex items-center justify-center rounded-md font-medium cursor-pointer select-none",
				"disabled:opacity-40 disabled:pointer-events-none",
				"focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent",
				variantStyles[variant],
				sizeStyles[size],
				fill && "w-full",
				iconOnly && "px-0 aspect-square",
				className,
			)}
			disabled={disabled}
			{...props}
		>
			{icon}
			{children}
			{iconRight}
		</button>
	);
});
