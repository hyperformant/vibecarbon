import {
  IconCreditCard,
  IconLanguage,
  IconLayoutDashboard,
  IconShieldLock,
} from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import {
  FeatureItem,
  FeatureItemDescription,
  FeatureItemIcon,
  FeatureItemTitle,
} from '../ui/feature-item';
import { Section } from '../ui/section';

/*
 * Feature grid. Adapted from Launch UI's "items" section (MIT) for Vite:
 * lucide -> Tabler icons, and the copy genericized as a starting point for the
 * generated app. The default copy is `home.features.*` in the locale files;
 * swap these for the capabilities that matter to your product.
 */

interface FeatureProps {
  title: string;
  description: string;
  icon: ReactNode;
}

interface FeaturesProps {
  title?: string;
  items?: FeatureProps[] | false;
  className?: string;
}

export default function Features({ title: titleProp, items: itemsProp, className }: FeaturesProps) {
  const { t } = useTranslation();
  const title = titleProp ?? t('home.features.title');
  const items: FeatureProps[] | false = itemsProp ?? [
    {
      title: t('home.features.auth.title'),
      description: t('home.features.auth.description'),
      icon: <IconShieldLock className="size-5 stroke-1" />,
    },
    {
      title: t('home.features.billing.title'),
      description: t('home.features.billing.description'),
      icon: <IconCreditCard className="size-5 stroke-1" />,
    },
    {
      title: t('home.features.admin.title'),
      description: t('home.features.admin.description'),
      icon: <IconLayoutDashboard className="size-5 stroke-1" />,
    },
    {
      title: t('home.features.docs.title'),
      description: t('home.features.docs.description'),
      icon: <IconLanguage className="size-5 stroke-1" />,
    },
  ];
  return (
    <Section className={className}>
      <div className="max-w-container mx-auto flex flex-col items-center gap-6 sm:gap-20">
        <h2 className="max-w-[560px] text-center text-3xl leading-tight font-semibold sm:text-5xl sm:leading-tight">
          {title}
        </h2>
        {items !== false && items.length > 0 && (
          <div className="grid auto-rows-fr grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {items.map((item) => (
              <FeatureItem key={item.title}>
                <FeatureItemTitle className="flex items-center gap-2">
                  <FeatureItemIcon>{item.icon}</FeatureItemIcon>
                  {item.title}
                </FeatureItemTitle>
                <FeatureItemDescription>{item.description}</FeatureItemDescription>
              </FeatureItem>
            ))}
          </div>
        )}
      </div>
    </Section>
  );
}
