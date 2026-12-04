/**
 * QuestionPrompt — the agent's question, shown in place of the chat input.
 *
 * It docks above the chat input, which stays: answers are given here, and
 * the chat input asks the agent about the question (`SessionPage`). One
 * muted tray: a slim row with the step and minimize / skip, the question at
 * full width, the options (a letter for one answer, a checkbox for several),
 * your own answer, then Back and Next / Send at the bottom.
 *
 * A single-choice option answers on tap and moves on. Multi-choice options
 * toggle; send moves on. The last step sends every answer. Rules live in
 * `lib/session/question-prompt.ts`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { TextInput, View } from 'react-native';
import { Text } from '@/components/ui/text';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { ComposerList } from '@/components/kortix/composer-popover';
import { PressableSurface } from '@/components/kortix/pressable-surface';
import { INPUT_FONT_FAMILY, INPUT_FONT_SIZE } from '@/components/kortix/pill-input';
import { haptics } from '@/lib/haptics';
import { CaretDownIcon, CaretUpIcon, CheckIcon, XIcon } from '@/lib/icons';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import {
  pickQuestionOption,
  questionStepAnswer,
  questionStepLabel,
} from '@/lib/session/question-prompt';
import type { QuestionAnswer, QuestionRequest } from '@/lib/session/types';

interface QuestionPromptProps {
  request: QuestionRequest;
  onReply: (requestId: string, answers: QuestionAnswer[]) => void | Promise<void>;
  onReject: (requestId: string) => void | Promise<void>;
  /** Focus the answer field at mount. */
  autoFocus?: boolean;
  /** The step on screen, so the host's chat input can name it in a clarification. */
  onStepChange?: (step: number) => void;
}

export function QuestionPrompt({ request, onReply, onReject, autoFocus, onStepChange }: QuestionPromptProps) {
  const tone = useTone();
  const colors = THEME[tone];

  const questions = request.questions;
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<QuestionAnswer[]>(() => questions.map(() => []));
  const [drafts, setDrafts] = useState<string[]>(() => questions.map(() => ''));
  const [replying, setReplying] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const submit = useCallback(async (action: () => void | Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setReplying(true);
    setError(null);
    try {
      await action();
      // The SDK removes the request; stay locked until the parent unmounts us.
    } catch {
      inFlight.current = false;
      setReplying(false);
      setError('Could not send your response. Please try again.');
    }
  }, []);

  const question = questions[step];
  const options = question?.options ?? [];
  const isMulti = question?.multiple ?? false;
  const showCustom = question?.custom !== false;
  const picked = answers[step] ?? [];
  const draft = drafts[step] ?? '';
  const isLast = step === questions.length - 1;
  const stepAnswer = question ? questionStepAnswer(question, picked, draft) : [];
  const canSend = stepAnswer.length > 0;
  const stepLabel = questionStepLabel(step, questions.length);

  const advance = useCallback(
    (answer: QuestionAnswer) => {
      if (inFlight.current) return;
      const next = answers.map((a, i) => (i === step ? answer : a));
      if (!isLast || !isMulti) setAnswers(next);
      if (isLast) {
        void submit(() => onReply(request.id, next));
        return;
      }
      setStep(step + 1);
    },
    [answers, step, isLast, isMulti, onReply, request.id, submit],
  );

  const pick = useCallback(
    (label: string) => {
      if (!question || inFlight.current) return;
      haptics.selection();
      const next = pickQuestionOption(question, picked, label);
      if (isMulti) {
        setAnswers(answers.map((a, i) => (i === step ? next : a)));
        return;
      }
      if (!isLast) setDrafts(drafts.map((d, i) => (i === step ? '' : d)));
      advance(next);
    },
    [question, picked, isMulti, answers, drafts, step, advance, isLast],
  );

  const send = useCallback(() => {
    if (canSend) advance(stepAnswer);
  }, [canSend, advance, stepAnswer]);

  const skip = useCallback(() => {
    void submit(() => onReject(request.id));
  }, [onReject, request.id, submit]);

  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    onStepChange?.(step);
  }, [step, onStepChange]);
  const canGoBack = step > 0 && !replying;

  if (!question) return null;

  return (
    <View className="px-4 pb-2 pt-1">
      {/* One muted tray: a slim meta row (step, minimize, skip), the
          question at full width, the options, then the answer row and the
          step's actions at the bottom, under the thumb. */}
      <View className="rounded-3xl bg-sidebar px-1.5 pb-1.5 pt-1">
        <View className="flex-row items-center pl-2.5">
          <Text
            className="font-roobert flex-1 text-sm text-muted-foreground"
            style={{ fontVariant: ['tabular-nums'] }}
          >
            {stepLabel ?? ''}
          </Text>
          {/* No hit slop: neighbours' slops overlap and steal taps. */}
          <Button
            variant="ghost"
            size="icon-md"
            onPress={() => setCollapsed((c) => !c)}
            accessibilityLabel={collapsed ? 'Show question' : 'Minimize question'}
            accessibilityState={{ expanded: !collapsed }}
          >
            <Icon as={collapsed ? CaretUpIcon : CaretDownIcon} size={16} className="text-muted-foreground" />
          </Button>
          <Button
            variant="ghost"
            size="icon-md"
            disabled={replying}
            onPress={skip}
            accessibilityLabel="Skip question"
          >
            <Icon as={XIcon} size={16} className="text-muted-foreground" />
          </Button>
        </View>
        <View className="gap-0.5 px-2.5 pb-1">
          <Text
            className="font-roobert-medium text-base leading-6"
            numberOfLines={collapsed ? 1 : undefined}
          >
            {question.question}
          </Text>
          {isMulti && !collapsed ? (
            <Text className="font-roobert text-sm text-muted-foreground">Select all that apply</Text>
          ) : null}
        </View>

        {!collapsed && options.length > 0 ? (
          <ComposerList keyboardShouldPersistTaps="handled">
            {options.map((opt, index) => {
              const isPicked = picked.includes(opt.label);
              return (
                <PressableSurface
                  key={opt.label}
                  onPress={() => pick(opt.label)}
                  accessibilityRole={isMulti ? 'checkbox' : 'button'}
                  disabled={replying}
                  accessibilityState={{ disabled: replying, ...(isMulti ? { checked: isPicked } : {}) }}
                  style={({ pressed }) => ({
                    flexDirection: 'row',
                    alignItems: 'flex-start',
                    gap: 12,
                    paddingHorizontal: 10,
                    paddingVertical: 10,
                    borderRadius: 16,
                    // Picked: the page colour on the muted tray, no border.
                    backgroundColor: isPicked ? colors.background : pressed ? colors.secondary : 'transparent',
                  })}
                >
                  {isMulti ? (
                    <View
                      className={
                        isPicked
                          ? 'mt-0.5 h-5 w-5 items-center justify-center rounded-md bg-kortix-blue'
                          : 'mt-0.5 h-5 w-5 rounded-md border border-border bg-background'
                      }
                    >
                      {isPicked ? <Icon as={CheckIcon} size={13} className="text-white" /> : null}
                    </View>
                  ) : (
                    <Text className="font-roobert w-4 text-sm leading-6 text-muted-foreground">
                      {optionLetter(index)}
                    </Text>
                  )}
                  <View className="flex-1 gap-0.5">
                    <Text className="font-roobert text-base leading-6">{opt.label}</Text>
                    {opt.description ? (
                      <Text className="font-roobert text-sm text-muted-foreground" numberOfLines={2}>
                        {opt.description}
                      </Text>
                    ) : null}
                  </View>
                </PressableSurface>
              );
            })}
          </ComposerList>
        ) : null}

        {error ? <Text variant="muted" className="px-2.5 pb-1">{error}</Text> : null}

        {!collapsed && showCustom ? (
          <TextInput
            value={draft}
            editable={!replying}
            onChangeText={(t) => {
              if (!inFlight.current) setDrafts(drafts.map((d, i) => (i === step ? t : d)));
            }}
            onSubmitEditing={send}
            placeholder={options.length > 0 ? 'Or type your own answer' : 'Type your answer'}
            placeholderTextColor={colors.mutedForeground}
            // Never raises the keyboard on its own: a question arrives while the
            // user reads. The return key sends and keeps the focus, so the
            // keyboard stays for the next step.
            autoFocus={autoFocus}
            returnKeyType="send"
            submitBehavior="submit"
            accessibilityLabel="Your answer"
            className="text-foreground"
            style={{
              fontFamily: INPUT_FONT_FAMILY,
              fontSize: INPUT_FONT_SIZE,
              minHeight: 40,
              paddingHorizontal: 10,
              paddingTop: 10,
              paddingBottom: 10,
            }}
          />
        ) : null}

        {/* The step's actions, under the thumb: Back, and Next or Send. The
            chat input under the card is for asking about the question. */}
        {!collapsed && (step > 0 || showCustom || isMulti) ? (
          <View className="flex-row items-center gap-2 pl-1 pt-1">
            {step > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                className="rounded-full"
                disabled={!canGoBack}
                onPress={() => { if (!inFlight.current) setStep(step - 1); }}
              >
                <Text>Back</Text>
              </Button>
            ) : null}
            <View className="flex-1" />
            {showCustom || isMulti ? (
              <Button
                variant={canSend ? 'default' : 'secondary'}
                size="sm"
                className="rounded-full"
                onPress={send}
                disabled={replying || !canSend}
                accessibilityLabel={isLast ? 'Send answer' : 'Next question'}
              >
                <Text>{isLast ? 'Send' : 'Next'}</Text>
              </Button>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** A, B, … Z, then AA, AB, … for the rare list longer than 26. */
export function optionLetter(index: number): string {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}
