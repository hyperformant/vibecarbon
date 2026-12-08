import { IconUser, IconUsers } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { PricingColumn, type PricingColumnProps } from '../ui/pricing-column';
import { Section } from '../ui/section';

/*
 * Pricing section. Adapted from Launch UI (MIT) for Vite: siteConfig removed,
 * lucide -> Tabler icons, and reframed from Launch UI's one-time purchase into
 * monthly subscription tiers (Starter / Pro / Team). Retint is automatic. The
 * default copy is `home.pricing.*` in the locale files.
 */

interface PricingProps {
  title?: string | false;
  description?: string | false;
  plans?: PricingColumnProps[] | false;
  className?: string;
}

export default function Pricing({
  title: titleProp,
  description: descriptionProp,
  plans: plansProp,
  className = '',
}: PricingProps) {
  const { t } = useTranslation();
  const title = titleProp ?? t('home.pricing.title');
  const description = descriptionProp ?? t('home.pricing.description');
  const plans: PricingColumnProps[] | false = plansProp ?? [
    {
      name: t('home.pricing.starter.name'),
      description: t('home.pricing.starter.description'),
      price: 0,
      priceNote: t('home.pricing.starter.priceNote'),
      cta: { variant: 'glow', label: t('home.pricing.starter.cta'), href: '/signup' },
      features: [
        t('home.pricing.starter.feature1'),
        t('home.pricing.starter.feature2'),
        t('home.pricing.starter.feature3'),
      ],
      variant: 'default',
    },
    {
      name: t('home.pricing.pro.name'),
      icon: <IconUser className="size-4" />,
      description: t('home.pricing.pro.description'),
      price: 29,
      priceNote: t('home.pricing.pro.priceNote'),
      cta: { variant: 'default', label: t('home.pricing.pro.cta'), href: '/signup' },
      features: [
        t('home.pricing.pro.feature1'),
        t('home.pricing.pro.feature2'),
        t('home.pricing.pro.feature3'),
        t('home.pricing.pro.feature4'),
      ],
      variant: 'glow-brand',
    },
    {
      name: t('home.pricing.team.name'),
      icon: <IconUsers className="size-4" />,
      description: t('home.pricing.team.description'),
      price: 99,
      priceNote: t('home.pricing.team.priceNote'),
      cta: { variant: 'default', label: t('home.pricing.team.cta'), href: '/signup' },
      features: [
        t('home.pricing.team.feature1'),
        t('home.pricing.team.feature2'),
        t('home.pricing.team.feature3'),
        t('home.pricing.team.feature4'),
      ],
      variant: 'glow',
    },
  ];

  return (
    <Section className={cn(className)}>
      <div className="mx-auto flex max-w-6xl flex-col items-center gap-12">
        {(title || description) && (
          <div className="flex flex-col items-center gap-4 px-4 text-center sm:gap-8">
            {title && (
              <h2 className="text-3xl leading-tight font-semibold sm:text-5xl sm:leading-tight">
                {title}
              </h2>
            )}
            {description && (
              <p className="text-md text-muted-foreground max-w-[600px] font-medium sm:text-xl">
                {description}
              </p>
            )}
          </div>
        )}
        {plans !== false && plans.length > 0 && (
          <div className="max-w-container mx-auto grid grid-cols-1 gap-8 sm:grid-cols-2 lg:grid-cols-3">
            {plans.map((plan) => (
              <PricingColumn
                key={plan.name}
                name={plan.name}
                icon={plan.icon}
                description={plan.description}
                price={plan.price}
                priceNote={plan.priceNote}
                cta={plan.cta}
                features={plan.features}
                variant={plan.variant}
                className={plan.className}
              />
            ))}
          </div>
        )}
      </div>
    </Section>
  );
}
