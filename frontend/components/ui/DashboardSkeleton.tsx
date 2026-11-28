import React from 'react';

const Shimmer: React.FC<{ className?: string; style?: React.CSSProperties }> = ({ className = '', style }) => (
    <div className={`skeleton-shimmer ${className}`} style={style} />
);

// Relative bar heights for the chart placeholder, so the empty chart panel
// reads as "a bar chart is about to render here" instead of a blank card.
const BAR_HEIGHTS = [38, 62, 45, 80, 55, 70, 40, 90, 50, 65, 35, 75, 58, 42];

const SkeletonCard: React.FC<{ rows?: number }> = ({ rows = 4 }) => (
    <div className="h-[320px] bg-bgElevation1 rounded-card border border-borderMedium p-5 flex flex-col gap-4">
        <Shimmer className="w-32 h-4 rounded-md" />
        <div className="flex-1 flex flex-col gap-3 justify-center">
            {Array.from({ length: rows }).map((_, i) => (
                <div key={i} className="flex items-center gap-3">
                    <Shimmer className="w-8 h-8 rounded-full shrink-0" />
                    <Shimmer className="flex-1 h-3 rounded-md" />
                    <Shimmer className="w-10 h-3 rounded-md shrink-0" />
                </div>
            ))}
        </div>
    </div>
);

export const DashboardSkeleton: React.FC = () => {
    return (
        <div className="flex flex-col gap-6 w-full max-w-screen-2xl mx-auto">
            {/* Header + Chart Skeleton */}
            <div className="rounded-card border border-borderMedium overflow-hidden shadow-lg h-[465px] bg-bgElevation1 flex flex-col">
                <div className="h-20 border-b border-border px-6 flex items-center gap-4">
                    <Shimmer className="w-11 h-11 rounded-full shrink-0" />
                    <div className="flex flex-col gap-2">
                        <Shimmer className="w-40 h-4 rounded-md" />
                        <Shimmer className="w-24 h-3 rounded-md" />
                    </div>
                    <div className="ml-auto flex gap-2">
                        <Shimmer className="w-16 h-7 rounded-md" />
                        <Shimmer className="w-16 h-7 rounded-md" />
                    </div>
                </div>
                <div className="flex-1 flex items-end gap-3 px-8 pb-8 pt-10">
                    {BAR_HEIGHTS.map((h, i) => (
                        <Shimmer key={i} className="flex-1 rounded-t-md" style={{ height: `${h}%` }} />
                    ))}
                </div>
            </div>

            {/* Bottom Grid Skeleton */}
            <section className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-10 gap-6">
                <div className="xl:col-span-4 flex flex-col gap-6">
                    <SkeletonCard />
                    <SkeletonCard />
                </div>
                <div className="xl:col-span-6 flex flex-col gap-6">
                    <SkeletonCard rows={5} />
                    <SkeletonCard rows={5} />
                </div>
            </section>
        </div>
    );
};
