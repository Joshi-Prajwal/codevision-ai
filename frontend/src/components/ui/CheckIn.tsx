import { Check, type LucideIcon, type LucideProps } from "lucide-react";
import { cn } from "@/lib/cn";

/** A check that settles in (scale with opacity, globals.css .check-in): a copy or a save confirmed. Usable wherever an icon is. */
export const CheckIn = ((props: LucideProps) => <Check {...props} className={cn("check-in", props.className)} />) as unknown as LucideIcon;
