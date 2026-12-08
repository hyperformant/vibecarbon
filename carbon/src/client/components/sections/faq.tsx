import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@/components/ui/accordion';
import { useDocsVisibility } from '@/hooks/api';

import { Section } from '../ui/section';

/*
 * FAQ section. Adapted from Launch UI (MIT) for Vite: points at the template's
 * own Base UI accordion (single-open by default, no Radix `type`/`collapsible`
 * props), next/link and siteConfig removed, and the copy genericized as a
 * starting point for the generated app. The default copy is `home.faq.*` in
 * the locale files.
 */

interface FAQItemProps {
  question: string;
  answer: ReactNode;
  value?: string;
  /**
   * Hide this entry when user documentation is turned off. For answers whose
   * subject is the docs themselves: an href filter cannot reach a link
   * embedded in prose, and an answer that only makes sense alongside a docs
   * site should go away with it rather than lose its link.
   */
  requiresUserDocs?: boolean;
}

interface FAQProps {
  title?: string;
  items?: FAQItemProps[] | false;
  className?: string;
}

const ANSWER_CLASS = 'text-muted-foreground mb-4 max-w-[640px] text-balance';

export default function FAQ({ title: titleProp, items: itemsProp, className }: FAQProps) {
  const { t } = useTranslation();
  const title = titleProp ?? t('home.faq.title');
  const items: FAQItemProps[] | false = itemsProp ?? [
    {
      question: t('home.faq.ownership.question'),
      answer: <p className={ANSWER_CLASS}>{t('home.faq.ownership.answer')}</p>,
    },
    {
      question: t('home.faq.stack.question'),
      answer: (
        <>
          <p className={ANSWER_CLASS}>{t('home.faq.stack.answerFrontend')}</p>
          <p className={ANSWER_CLASS}>{t('home.faq.stack.answerBackend')}</p>
        </>
      ),
    },
    {
      question: t('home.faq.billing.question'),
      answer: <p className={ANSWER_CLASS}>{t('home.faq.billing.answer')}</p>,
    },
    {
      question: t('home.faq.deploy.question'),
      answer: <p className={ANSWER_CLASS}>{t('home.faq.deploy.answer')}</p>,
    },
    {
      question: t('home.faq.docs.question'),
      requiresUserDocs: true,
      answer: (
        <p className={ANSWER_CLASS}>
          {t('home.faq.docs.answer')}{' '}
          <a href="/docs" className="text-foreground underline">
            {t('home.faq.docs.link')}
          </a>
        </p>
      ),
    },
  ];
  const { userDocsEnabled } = useDocsVisibility();

  const visibleItems =
    items === false ? false : items.filter((item) => userDocsEnabled || !item.requiresUserDocs);

  return (
    <Section className={className}>
      <div className="max-w-container mx-auto flex flex-col items-center gap-8">
        <h2 className="text-center text-3xl font-semibold sm:text-5xl">{title}</h2>
        {visibleItems !== false && visibleItems.length > 0 && (
          <Accordion className="w-full max-w-[800px]">
            {visibleItems.map((item, index) => (
              <AccordionItem
                key={item.value ?? item.question}
                value={item.value || `item-${index + 1}`}
              >
                <AccordionTrigger>{item.question}</AccordionTrigger>
                <AccordionContent>{item.answer}</AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        )}
      </div>
    </Section>
  );
}
