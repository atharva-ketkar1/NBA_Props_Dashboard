import React, { useEffect, useState } from 'react';
import { ImageOff } from 'lucide-react';

interface ImageWithFallbackProps extends React.ImgHTMLAttributes<HTMLImageElement> {
    fallbackSrc?: string;
    fallbackComponent?: React.ReactNode;
}

export const ImageWithFallback: React.FC<ImageWithFallbackProps> = ({
    src,
    alt,
    fallbackSrc,
    fallbackComponent,
    className,
    ...props
}) => {
    const [stage, setStage] = useState<'primary' | 'fallback' | 'error'>('primary');

    // Re-arm on every src change so one player's missing headshot doesn't
    // permanently stick the fallback for every player shown after it —
    // callers reuse the same element across selections without a `key`.
    useEffect(() => {
        setStage('primary');
    }, [src]);

    if (stage === 'error' || (stage === 'fallback' && !fallbackSrc)) {
        if (fallbackComponent) {
            return <>{fallbackComponent}</>;
        }
        return (
            <div className={`flex items-center justify-center bg-bgElevation1 text-gray-500 ${className}`}>
                <ImageOff className="w-1/2 h-1/2" />
            </div>
        );
    }

    if (stage === 'fallback' && fallbackSrc) {
        return (
            <img
                src={fallbackSrc}
                alt={alt}
                className={className}
                onError={() => setStage('error')}
                {...props}
            />
        );
    }

    return (
        <img
            src={src}
            alt={alt}
            className={className}
            onError={() => setStage('fallback')}
            {...props}
        />
    );
};
